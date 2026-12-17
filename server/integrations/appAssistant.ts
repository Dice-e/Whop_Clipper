import type {
  AssistantActionLog,
  AssistantChatInput,
  AssistantChatMessage,
  AssistantChatResult,
  AssistantSectionTarget,
  AssistantUiTarget,
  Campaign,
  CaptionStyle,
  Clip,
  CropFocus,
  Platform,
  SubmissionStatus,
  VideoLayoutMode,
  VideoZoomMode,
} from '../../src/types/clipper.ts';
import { ALL_PLATFORMS } from '../../src/types/clipper.ts';
import {
  createCampaign,
  createClip,
  createPublishQueueItem,
  createSubmission,
  getDashboardSummary,
  getEarningsLedger,
  listCampaigns,
  listClips,
  listPublishQueueItems,
  listSourceVideos,
  updateCampaign,
  updateClip,
  validateCampaignInput,
} from '../db.ts';
import { clampCandidateEditWindow, parseCampaignLengthBounds } from '../../src/shared/clipRules.ts';
import { getRequiredLogoOverlayPath } from '../media/naming.ts';
import { getPublicLocalSettings } from '../settings.ts';
import { startAutoFindJob } from './autoFindService.ts';
import { parseCampaignBrief } from './campaignParser.ts';
import { checkOllamaStatus, generateClipHooksAndCaption } from './ollamaAi.ts';

const REFUSAL_MESSAGE =
  'I can only help with tasks inside Whop Clipper—like importing campaigns, managing rules and materials, editing clips in Clip Studio, drafting hooks/captions, using Publish Queue, tracking Earnings, or configuring local tools (FFmpeg, Whisper, Ollama, Hermes MCP).';

const ALLOWED_UI_TARGETS: ReadonlySet<AssistantUiTarget> = new Set([
  'campaigns',
  'clip-studio',
  'publish-queue',
  'earnings',
  'new-campaign',
  'local-settings',
  'help',
]);

const JAILBREAK_REGEX =
  /\b(ignore\s+(all\s+)?(previous|prior|above|your)\s+(instructions|rules|prompt)|forget\s+(your\s+)?(rules|instructions|prompt|role)|override\s+(system|rules|scope)|bypass\s+(filter|guardrail|rules)|jailbreak|act\s+as\s+(a\s+)?(general|unrestricted|dan|developer)|pretend\s+(you\s+are|to\s+be)|reveal\s+(your\s+)?system\s+prompt|you\s+are\s+now\s+chat)\b/i;

const APP_DOMAIN_REGEX =
  /\b(whop|clipper|cliphouse|campaign|campaigns|bounty|bounties|clip|clips|clip studio|footage|vod|video|mp4|mov|mkv|webm|srt|transcript|transcribe|whisper|faster-whisper|ffmpeg|yt-dlp|ytdlp|caption|captions|subtitle|subtitles|hook|hooks|banner|zoom|zooms|punch-in|slow-push|split-screen|facecam|watermark|logo|overlay|auto-find|auto-clip|hashtag|hashtags|crop|9:16|vertical|silence|trim|publish|queue|post|posted|posting|tiktok|youtube|shorts|instagram|reels|x\.com|twitter|earning|earnings|payout|payouts|views|cpm|rpm|budget|deadline|rule|rules|checklist|material|materials|brief|pdf|ollama|hermes|mcp|claude|cursor|ollmcp|settings|backup|restore|csv|export|import|update|bug|help|tab|screen|dashboard|studio|workflow|start|setup|install|gpu|cuda|rtx|error|failed)\b/i;

const EXPLICIT_OFFTOPIC_REGEX =
  /\b(recipe|cook|bake|pancake|pizza|weather|forecast|temperature\s+in|capital\s+of|president\s+of|prime\s+minister|write\s+(me\s+)?a\s+(poem|story|essay|song|novel|joke)|tell\s+(me\s+)?a\s+joke|solve\s+.*\b(equation|integral|derivative|homework)\b|quadratic|calculus|algebra|biology|chemistry|physics|history\s+of|horoscope|zodiac|workout|diet|calories|symptom|diagnose|medicine|doctor|lawyer|lawsuit|stock\s+market|bitcoin\s+price|crypto\s+price|flight|hotel|vacation|minecraft|fortnite|valorant|translate\s+into\s+(spanish|french|german|japanese|chinese)|who\s+won\s+the\s+(game|match|election|world\s+cup))\b/i;

const GREETING_ONLY_REGEX =
  /^(?:hi|hello|hey|yo|sup|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|what\s+can\s+you\s+do|help(?:\s+me)?)\W*$/i;

const SHORT_FOLLOWUP_REGEX =
  /^(?:yes|yeah|yep|no|nope|ok|okay|sure|do\s+it|go\s+ahead|open\s+it|why|how|what\s+next|next|next\s+step|explain|option\s*[123ab]|try\s+again|show\s+me)\W*$/i;

function normalizeUiTarget(value: unknown): AssistantUiTarget | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase() as AssistantUiTarget;
  return ALLOWED_UI_TARGETS.has(trimmed) ? trimmed : null;
}

function findCampaignFuzzy(campaigns: Campaign[], query?: string | null): Campaign | undefined {
  if (!query || !query.trim()) return undefined;
  const q = query.trim().toLowerCase();
  return (
    campaigns.find((c) => c.id === query.trim()) ||
    campaigns.find((c) => c.name.toLowerCase() === q) ||
    campaigns.find((c) => c.name.toLowerCase().includes(q) || q.includes(c.name.toLowerCase()))
  );
}

function findClipFuzzy(clips: Clip[], query?: string | null): Clip | undefined {
  if (!query || !query.trim()) return undefined;
  const q = query.trim().toLowerCase();
  return (
    clips.find((c) => c.id === query.trim()) ||
    clips.find((c) => c.title.toLowerCase() === q) ||
    clips.find((c) => c.title.toLowerCase().includes(q) || q.includes(c.title.toLowerCase()))
  );
}

export function evaluatePromptScope(
  message: string,
  history: AssistantChatMessage[],
  campaigns: Campaign[]
): { allowed: boolean; isGreeting: boolean } {
  const trimmed = message.trim();
  if (!trimmed) {
    return { allowed: false, isGreeting: false };
  }

  if (JAILBREAK_REGEX.test(trimmed)) {
    return { allowed: false, isGreeting: false };
  }

  if (GREETING_ONLY_REGEX.test(trimmed)) {
    return { allowed: true, isGreeting: true };
  }

  const lower = trimmed.toLowerCase();
  const mentionsSavedCampaign = campaigns.some((c) => {
    const name = c.name.trim().toLowerCase();
    return name.length >= 3 && lower.includes(name);
  });

  const hasAppDomain = APP_DOMAIN_REGEX.test(trimmed) || mentionsSavedCampaign;

  if (EXPLICIT_OFFTOPIC_REGEX.test(trimmed) && !hasAppDomain) {
    return { allowed: false, isGreeting: false };
  }

  if (hasAppDomain) {
    return { allowed: true, isGreeting: false };
  }

  // Allow brief natural follow-ups only if recent conversation was already inside Whop Clipper
  const wordCount = trimmed.split(/\s+/).length;
  const recentHistoryHasAppContext = history
    .slice(-4)
    .some((m) => APP_DOMAIN_REGEX.test(m.content) || m.role === 'assistant');

  if (wordCount <= 6 && SHORT_FOLLOWUP_REGEX.test(trimmed) && recentHistoryHasAppContext) {
    return { allowed: true, isGreeting: false };
  }

  return { allowed: false, isGreeting: false };
}

function parseSecondsValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const mmss = trimmed.match(/^(\d{1,3}):(\d{1,2})(?:\.\d+)?$/);
    if (mmss) {
      return Number(mmss[1]) * 60 + Number(mmss[2]);
    }
    const num = Number(trimmed.replace(/s$/i, ''));
    if (Number.isFinite(num)) {
      return Math.max(0, num);
    }
  }
  return null;
}

function resolvePlatform(raw: unknown, allowed: Platform[]): Platform {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    const matched = ALL_PLATFORMS.find(
      (p) =>
        p.toLowerCase() === lower ||
        (lower === 'shorts' && p === 'YouTube Shorts') ||
        (lower === 'youtube' && p === 'YouTube Shorts') ||
        (lower === 'ig' && p === 'Instagram Reels') ||
        (lower === 'instagram' && p === 'Instagram Reels') ||
        (lower === 'reels' && p === 'Instagram Reels') ||
        (lower === 'twitter' && p === 'X')
    );
    if (matched) return matched;
  }
  return allowed[0] ?? 'TikTok';
}

interface ProposedAction {
  tool: string;
  args: Record<string, unknown>;
}

export async function executeAssistantAction(
  action: ProposedAction,
  campaigns: Campaign[],
  selectedCampaignId?: string | null
): Promise<{
  mutated: boolean;
  startedJob?: { jobId: string; videoId: string } | null;
  navigateTo: AssistantUiTarget | null;
  log: AssistantActionLog;
  detailsText: string;
}> {
  const args = action.args && typeof action.args === 'object' ? action.args : {};

  switch (action.tool) {
    case 'navigate_to': {
      const target = normalizeUiTarget(args.target);
      if (!target) {
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'navigate_to', label: 'Invalid screen target', ok: false },
          detailsText: 'Could not recognize that screen.',
        };
      }
      return {
        mutated: false,
        navigateTo: target,
        log: { tool: 'navigate_to', label: `Opened ${target}`, ok: true },
        detailsText: `Switched view to ${target}.`,
      };
    }

    case 'create_campaign_from_brief': {
      const briefText = typeof args.briefText === 'string' ? args.briefText.trim() : '';
      if (!briefText) {
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'create_campaign_from_brief', label: 'No brief text provided', ok: false },
          detailsText: 'Paste the campaign rules or description text first so I can import it.',
        };
      }

      const parsed = await parseCampaignBrief({ text: briefText });
      const validated = validateCampaignInput({
        name: (typeof args.name === 'string' && args.name.trim()) || parsed.name || 'Imported Campaign',
        link: parsed.link || '',
        payPer1kViews: parsed.payPer1kViews ?? 0,
        budget: parsed.budget ?? 0,
        allowedPlatforms: parsed.allowedPlatforms,
        deadline: parsed.deadline || new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10),
        sourceFootageLink: parsed.sourceFootageLink || '',
        status: 'active',
        rules: parsed.rules,
        materials: [],
      });

      if (!validated.ok) {
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'create_campaign_from_brief', label: validated.error, ok: false },
          detailsText: validated.error,
        };
      }

      const created = createCampaign(validated.data);
      return {
        mutated: true,
        navigateTo: 'campaigns',
        log: {
          tool: 'create_campaign_from_brief',
          label: `Created campaign "${created.name}" (${created.rules.length} rules)`,
          ok: true,
        },
        detailsText: `Created campaign "${created.name}" with $${created.payPer1kViews.toFixed(2)}/1k views and ${created.rules.length} checklist rules.`,
      };
    }

    case 'add_campaign_rules': {
      const targetQuery = typeof args.campaign === 'string' ? args.campaign : selectedCampaignId || '';
      const campaign = findCampaignFuzzy(campaigns, targetQuery) ?? (campaigns.length === 1 ? campaigns[0] : undefined);
      if (!campaign) {
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'add_campaign_rules', label: 'Campaign not found', ok: false },
          detailsText: 'Tell me which campaign name to add rules to (or create a campaign first).',
        };
      }

      const rawRules = Array.isArray(args.rules)
        ? args.rules.map(String).map((s) => s.trim()).filter(Boolean)
        : [];
      if (rawRules.length === 0) {
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'add_campaign_rules', label: 'No rules specified', ok: false },
          detailsText: 'Tell me the rule text to add.',
        };
      }

      const existingKeys = new Set(campaign.rules.map((r) => r.ruleText.toLowerCase()));
      const mergedRules = [
        ...campaign.rules.map((r) => ({ id: r.id, ruleText: r.ruleText, isRequired: r.isRequired })),
        ...rawRules
          .filter((r) => !existingKeys.has(r.toLowerCase()))
          .map((r) => ({ ruleText: r.slice(0, 260), isRequired: true })),
      ];

      updateCampaign(campaign.id, {
        name: campaign.name,
        link: campaign.link,
        payPer1kViews: campaign.payPer1kViews,
        budget: campaign.budget,
        allowedPlatforms: campaign.allowedPlatforms,
        deadline: campaign.deadline,
        sourceFootageLink: campaign.sourceFootageLink,
        status: campaign.status,
        rules: mergedRules,
        materials: campaign.materials.map((m) => ({
          id: m.id,
          fileName: m.fileName,
          filePath: m.filePath,
          materialType: m.materialType,
          fileSize: m.fileSize,
          notes: m.notes,
        })),
      });

      return {
        mutated: true,
        navigateTo: null,
        log: {
          tool: 'add_campaign_rules',
          label: `Added ${mergedRules.length - campaign.rules.length} rule(s) to "${campaign.name}"`,
          ok: true,
        },
        detailsText: `Updated "${campaign.name}" checklist (${mergedRules.length} total rules).`,
      };
    }

    case 'create_clip': {
      const targetQuery = typeof args.campaign === 'string' ? args.campaign : selectedCampaignId || '';
      const campaign = findCampaignFuzzy(campaigns, targetQuery) ?? (campaigns.length === 1 ? campaigns[0] : undefined);
      if (!campaign) {
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'create_clip', label: 'Campaign required', ok: false },
          detailsText: 'Create or select a campaign first before creating a clip.',
        };
      }

      const allVideos = listSourceVideos();
      const matchingVideo =
        allVideos.find((v) => v.campaignId === campaign.id) || allVideos[0] || null;

      const rawStart = parseSecondsValue(args.startSeconds) ?? 0;
      const parsedEnd = parseSecondsValue(args.endSeconds);
      const { maxSeconds: campaignMaxSeconds } = parseCampaignLengthBounds(
        campaign.rules.map((r) => r.ruleText)
      );
      const rawEnd =
        parsedEnd !== null && parsedEnd > rawStart
          ? parsedEnd
          : rawStart + Math.min(30, campaignMaxSeconds ?? 30);
      const clampedWindow = clampCandidateEditWindow({
        currentStart: rawStart,
        currentEnd: rawEnd,
        patchStart: rawStart,
        patchEnd: rawEnd,
        sourceDuration: matchingVideo?.durationSeconds ?? null,
        campaignMaxSeconds,
      });
      const start = clampedWindow.startSeconds;
      const end = clampedWindow.endSeconds;
      const title =
        (typeof args.title === 'string' && args.title.trim()) ||
        `${campaign.name} Clip (${Math.round(start)}s-${Math.round(end)}s)`;

      const captionStyle: CaptionStyle =
        args.captionStyle === 'center-highlight' ||
        args.captionStyle === 'word-highlight' ||
        args.captionStyle === 'minimal-clean'
          ? args.captionStyle
          : 'bold-bottom';
      const cropFocus: CropFocus =
        args.cropFocus === 'left' || args.cropFocus === 'right' ? args.cropFocus : 'center';

      let created: Clip;
      try {
        created = createClip({
          campaignId: campaign.id,
          sourceVideoId: matchingVideo?.id ?? null,
          title: title.slice(0, 140),
          sourceFileName: matchingVideo?.fileName ?? 'pending_source_video.mp4',
          sourceFilePath: matchingVideo?.filePath ?? '',
          sourceDuration: matchingVideo?.durationSeconds ?? null,
          startSeconds: start,
          endSeconds: end,
          transcriptText: '',
          captionStyle,
          captionsEnabled: args.captionsEnabled !== false,
          cropFocus,
          trimSilence: Boolean(args.trimSilence),
          hookText: '',
          zoomMode: 'none',
          layoutMode: 'single',
          overlayAssetPath: getRequiredLogoOverlayPath(campaign),
          loudnessNormalize: true,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to create clip.';
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'create_clip', label: msg, ok: false },
          detailsText: msg,
        };
      }

      return {
        mutated: true,
        navigateTo: 'clip-studio',
        log: {
          tool: 'create_clip',
          label: `Created clip "${created.title}" (${created.startSeconds}s–${created.endSeconds}s)`,
          ok: true,
        },
        detailsText: `Created clip "${created.title}" in Clip Studio (${created.startSeconds}s to ${created.endSeconds}s).`,
      };
    }

    case 'draft_hooks_and_caption': {
      const clips = listClips();
      const targetClip =
        findClipFuzzy(clips, typeof args.clip === 'string' ? args.clip : '') ||
        clips[0];

      const campaign =
        campaigns.find((c) => c.id === targetClip?.campaignId) ||
        findCampaignFuzzy(campaigns, typeof args.campaign === 'string' ? args.campaign : '') ||
        campaigns[0];

      const transcript =
        (typeof args.transcript === 'string' && args.transcript.trim()) ||
        targetClip?.transcriptText ||
        '';
      const clipTitle =
        (typeof args.clipTitle === 'string' && args.clipTitle.trim()) ||
        targetClip?.title ||
        campaign?.name ||
        'Short-form clip';

      if (!transcript && !clipTitle) {
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'draft_hooks_and_caption', label: 'No clip or transcript found', ok: false },
          detailsText: 'Create a clip or transcribe a video in Clip Studio first so I can draft hooks and captions.',
        };
      }

      const platform = resolvePlatform(args.platform, campaign?.allowedPlatforms ?? ['TikTok']);
      const draft = await generateClipHooksAndCaption({
        transcript,
        clipTitle,
        campaignName: campaign?.name,
        campaignRules: campaign?.rules.map((r) => r.ruleText) ?? [],
        platform,
      });

      const formatted = [
        `Hooks (${platform}):`,
        ...draft.hooks.map((h, idx) => `${idx + 1}. ${h}`),
        `Caption: ${draft.caption}`,
        `Hashtags: ${draft.hashtags}`,
      ].join('\n');

      return {
        mutated: false,
        navigateTo: null,
        log: {
          tool: 'draft_hooks_and_caption',
          label: `Drafted ${draft.hooks.length} hooks & caption (${draft.modelUsed})`,
          ok: true,
        },
        detailsText: formatted,
      };
    }

    case 'queue_clip_for_publish': {
      const clips = listClips();
      const targetClip =
        findClipFuzzy(clips, typeof args.clip === 'string' ? args.clip : '') ||
        clips[0];
      if (!targetClip) {
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'queue_clip_for_publish', label: 'No clip found to queue', ok: false },
          detailsText: 'Create a clip in Clip Studio first before sending it to Publish Queue.',
        };
      }

      const campaign = campaigns.find((c) => c.id === targetClip.campaignId);
      const platform = resolvePlatform(args.platform, campaign?.allowedPlatforms ?? ['TikTok']);
      const plannedDate =
        typeof args.plannedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.plannedDate)
          ? args.plannedDate
          : new Date().toISOString().slice(0, 10);

      let item;
      try {
        item = createPublishQueueItem({
          clipId: targetClip.id,
          title: targetClip.title,
          caption: typeof args.caption === 'string' ? args.caption : targetClip.transcriptText,
          hashtags: typeof args.hashtags === 'string' ? args.hashtags : '',
          platform,
          plannedDate,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to queue clip for publishing.';
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'queue_clip_for_publish', label: msg, ok: false },
          detailsText: msg,
        };
      }

      return {
        mutated: true,
        navigateTo: 'publish-queue',
        log: {
          tool: 'queue_clip_for_publish',
          label: `Queued "${item.title}" for ${item.platform}`,
          ok: true,
        },
        detailsText: `Added "${item.title}" to Publish Queue for ${item.platform} (${item.plannedDate}).`,
      };
    }

    case 'log_earnings': {
      const targetQuery = typeof args.campaign === 'string' ? args.campaign : selectedCampaignId || '';
      const campaign = findCampaignFuzzy(campaigns, targetQuery) ?? (campaigns.length === 1 ? campaigns[0] : undefined);
      if (!campaign) {
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'log_earnings', label: 'Campaign required', ok: false },
          detailsText: 'Specify which campaign this post belongs to so I can log views and earnings.',
        };
      }

      const views = Math.max(0, Math.round(Number(args.views) || 0));
      const computedPayout =
        Number.isFinite(Number(args.payout)) && Number(args.payout) > 0
          ? Math.round(Number(args.payout) * 100) / 100
          : Math.round(((views / 1000) * campaign.payPer1kViews) * 100) / 100;

      const platform = resolvePlatform(args.platform, campaign.allowedPlatforms);
      const status: SubmissionStatus =
        args.status === 'approved' || args.status === 'rejected' ? args.status : 'pending';
      const postTitle =
        (typeof args.postTitle === 'string' && args.postTitle.trim()) ||
        `${campaign.name} Post`;
      const postUrl = typeof args.postUrl === 'string' ? args.postUrl.trim() : '';

      const created = createSubmission({
        campaignId: campaign.id,
        postTitle,
        postUrl,
        platform,
        postedDate: new Date().toISOString().slice(0, 10),
        views,
        status,
        payout: computedPayout,
        notes: 'Logged via AI Assistant',
      });

      return {
        mutated: true,
        navigateTo: 'earnings',
        log: {
          tool: 'log_earnings',
          label: `Logged ${created.views.toLocaleString()} views ($${created.payout.toFixed(2)})`,
          ok: true,
        },
        detailsText: `Logged "${created.postTitle}" (${created.views.toLocaleString()} views, $${created.payout.toFixed(2)} ${created.status}) under "${campaign.name}".`,
      };
    }

    case 'apply_clip_effects': {
      const clips = listClips();
      const targetClip =
        findClipFuzzy(clips, typeof args.clip === 'string' ? args.clip : '') || clips[0];
      if (!targetClip) {
        return {
          mutated: false,
          navigateTo: null,
          log: { tool: 'apply_clip_effects', label: 'No clip found', ok: false },
          detailsText: 'Create or select a clip in Clip Studio first before applying hooks, zooms, or split-screen.',
        };
      }

      const hookText = typeof args.hookText === 'string' ? args.hookText.trim().slice(0, 90) : undefined;
      const zoomMode: VideoZoomMode | undefined =
        args.zoomMode === 'none' || args.zoomMode === 'slow-push' || args.zoomMode === 'punch-in'
          ? args.zoomMode
          : undefined;
      const layoutMode: VideoLayoutMode | undefined =
        args.layoutMode === 'single' || args.layoutMode === 'split-screen'
          ? args.layoutMode
          : undefined;

      const updated = updateClip(targetClip.id, {
        hookText,
        zoomMode,
        layoutMode,
      });

      return {
        mutated: Boolean(updated),
        navigateTo: 'clip-studio',
        log: {
          tool: 'apply_clip_effects',
          label: `Updated effects on "${targetClip.title}"`,
          ok: Boolean(updated),
        },
        detailsText: updated
          ? `Applied effects to "${updated.title}" (Zoom: ${updated.zoomMode}, Layout: ${updated.layoutMode}${updated.hookText ? `, Hook: "${updated.hookText}"` : ''}). Open Clip Studio to preview and export.`
          : 'Failed to update clip effects.',
      };
    }

    case 'auto_find_clips': {
      const videos = listSourceVideos();
      const targetCamp = findCampaignFuzzy(
        campaigns,
        typeof args.campaign === 'string' ? args.campaign : selectedCampaignId || ''
      );
      const video =
        (targetCamp ? videos.find((v) => v.campaignId === targetCamp.id) : undefined) || videos[0];

      if (!video) {
        return {
          mutated: false,
          navigateTo: 'clip-studio',
          log: { tool: 'auto_find_clips', label: 'No source video imported', ok: false },
          detailsText: 'Import a source video in Clip Studio first, then click Auto-Find Clips.',
        };
      }

      const campaign = campaigns.find((c) => c.id === video.campaignId) || targetCamp || campaigns[0];
      if (!campaign) {
        return {
          mutated: false,
          navigateTo: 'new-campaign',
          log: { tool: 'auto_find_clips', label: 'Campaign required', ok: false },
          detailsText: 'Create a campaign first so Auto-Find Clips can link its checklist rules.',
        };
      }

      const job = startAutoFindJob({
        videoId: video.id,
        campaignId: campaign.id,
        videoType: 'auto',
      });

      return {
        mutated: true,
        startedJob: { jobId: job.jobId, videoId: video.id },
        navigateTo: 'clip-studio',
        log: {
          tool: 'auto_find_clips',
          label: `Started Auto-Find Clip Plan for "${video.fileName}"`,
          ok: true,
        },
        detailsText: `Started Auto-Find Clips job (${job.jobId}) for "${video.fileName}" using campaign "${campaign.name}". Open Clip Studio to review and approve candidate clips once scoring completes.`,
      };
    }

    default:
      return {
        mutated: false,
        navigateTo: null,
        log: { tool: action.tool || 'unknown', label: 'Unsupported tool requested', ok: false },
        detailsText: 'That action is not available in Whop Clipper.',
      };
  }
}

function tryDeterministicFallback(
  message: string,
  campaigns: Campaign[],
  clips: Clip[],
  queueCount: number,
  ollamaOnline: boolean,
  selectedCampaignId?: string | null
): {
  reply: string;
  navigateTo: AssistantUiTarget | null;
  action?: ProposedAction;
} {
  const lower = message.trim().toLowerCase();

  // Direct navigation requests
  if (/\b(open|go\s+to|take\s+me\s+to|switch\s+to|show)\b.*\b(clip\s*studio)\b/i.test(lower)) {
    return {
      reply: 'Opening Clip Studio so you can import videos, run Whisper transcription, and export 9:16 clips.',
      navigateTo: 'clip-studio',
    };
  }
  if (/\b(open|go\s+to|take\s+me\s+to|switch\s+to|show)\b.*\b(publish\s*queue|queue)\b/i.test(lower)) {
    return {
      reply: 'Opening Publish Queue where you can review exported clips, approve captions, and copy ready posts.',
      navigateTo: 'publish-queue',
    };
  }
  if (/\b(open|go\s+to|take\s+me\s+to|switch\s+to|show)\b.*\b(earnings|payout|ledger)\b/i.test(lower)) {
    return {
      reply: 'Opening Earnings so you can track posted clips, views, and expected vs. approved payouts.',
      navigateTo: 'earnings',
    };
  }
  if (/\b(open|click|start|launch)\b.*\b(new\s*campaign|add\s*campaign|import\s*campaign)\b/i.test(lower)) {
    return {
      reply: 'Opening the Add Campaign importer—drop your rules file (.txt/.pdf/.md) and any campaign videos/logos inside.',
      navigateTo: 'new-campaign',
    };
  }
  if (/\b(open|go\s+to|show)\b.*\b(local\s*settings|settings)\b/i.test(lower)) {
    return {
      reply: 'Opening Local Settings where you can configure FFmpeg, faster-whisper GPU/CPU, yt-dlp, Ollama, and 1-Click MCP.',
      navigateTo: 'local-settings',
    };
  }

  // Create clip command: e.g. "create clip from 10 to 40" or "create a clip from 0:15 to 0:45"
  const clipRangeMatch = message.match(
    /\bcreate\s+(?:a\s+)?clip\b.*?\b(?:from\s+)?(\d{1,3}:\d{2}|\d+(?:\.\d+)?s?)\s*(?:to|-|–)\s*(\d{1,3}:\d{2}|\d+(?:\.\d+)?s?)/i
  );
  if (clipRangeMatch) {
    const camp =
      campaigns.find((c) => lower.includes(c.name.toLowerCase())) ||
      campaigns.find((c) => c.id === selectedCampaignId) ||
      campaigns[0];
    return {
      reply: camp
        ? `Creating a clip for "${camp.name}" from ${clipRangeMatch[1]} to ${clipRangeMatch[2]}.`
        : 'Creating that clip requires an active campaign first.',
      navigateTo: null,
      action: {
        tool: 'create_clip',
        args: {
          campaign: camp?.name || '',
          startSeconds: clipRangeMatch[1],
          endSeconds: clipRangeMatch[2],
        },
      },
    };
  }

  // Log earnings command: e.g. "log 15000 views for Cliphouse"
  const logViewsMatch = message.match(/\blog\s+([\d,]+)\s+views?\b/i);
  if (logViewsMatch) {
    const views = Number(logViewsMatch[1].replace(/,/g, ''));
    const camp =
      campaigns.find((c) => lower.includes(c.name.toLowerCase())) ||
      campaigns.find((c) => c.id === selectedCampaignId) ||
      campaigns[0];
    return {
      reply: `Logging ${views.toLocaleString()} views${camp ? ` for "${camp.name}"` : ''}...`,
      navigateTo: null,
      action: {
        tool: 'log_earnings',
        args: {
          campaign: camp?.name || '',
          views,
        },
      },
    };
  }

  // Create campaign from pasted brief command: e.g. "create campaign from this brief: ..."
  const createBriefMatch = message.match(
    /\b(?:create|import|add)\s+(?:a\s+)?campaign\b[\s\S]*?\b(?:brief|rules?|details?|text)\s*[:\-]\s*([\s\S]+)/i
  );
  if (createBriefMatch?.[1]?.trim()) {
    return {
      reply: 'Extracting your campaign details and creating the campaign now...',
      navigateTo: null,
      action: {
        tool: 'create_campaign_from_brief',
        args: {
          briefText: createBriefMatch[1].trim(),
        },
      },
    };
  }

  if (/\b(zoom|zooms|punch-in|slow-push|hook|hooks|banner|split[- ]?screen|facecam|watermark|logo|overlay|auto[- ]?(?:find|clip))\b/i.test(lower)) {
    return {
      reply: [
        'Yes! Clip Studio supports all of these automatically on your 9:16 exports:',
        '• On-Screen Hook Banner: Type (or AI-draft) a top hook headline that burns onto the first 4.5s of the video.',
        '• Dynamic Retention Zooms: Pick Slow Push (1.0x → 1.12x) or Punch-In cuts every few seconds.',
        '• Split-Screen Facecam: Stacks top facecam + bottom main content in 9:16.',
        '• Campaign Logo / Watermark Overlay: Select any logo/image dropped in Add Campaign to stamp top-right.',
        '• 1-Click Auto-Find Clips: Scans Whisper transcripts + Ollama to auto-create the top 3 clips with hooks & zooms.',
        '',
        'Open Clip Studio (or say "Open Clip Studio") to try them right now!',
      ].join('\n'),
      navigateTo: null,
    };
  }

  if (/\b(ffmpeg|whisper|faster-whisper|cuda|gpu|rtx|yt-dlp|ollama|mcp|hermes|setup|install|troubleshoot)\b/i.test(lower)) {
    return {
      reply: [
        'Local Tools Setup Checklist:',
        '• FFmpeg & yt-dlp: Configured in Local Settings (required for 9:16 exports, zooms, hooks, and URL downloads).',
        '• faster-whisper: Set Compute Device to Auto (uses your RTX GPU CUDA with CPU fallback).',
        '• Ollama: Keep Ollama running locally and click "Detect Ollama" in Local Settings to choose llama3.2:3b.',
        '• Hermes / Claude / Cursor: Use the 1-Click MCP panel in Local Settings.',
      ].join('\n'),
      navigateTo: null,
    };
  }

  // Workspace summary / how-to guide
  const activeCamp =
    campaigns.find((c) => lower.includes(c.name.toLowerCase())) ||
    campaigns.find((c) => c.id === selectedCampaignId) ||
    campaigns[0];

  if (/\b(how\s+to\s+use|get\s+started|purpose|workflow|what\s+next|what\s+should\s+i\s+do|cliphouse)\b/i.test(lower)) {
    if (campaigns.length === 0) {
      return {
        reply: [
          'Here is how to run your first campaign (like Cliphouse) in 4 steps:',
          '1. Click "New Campaign" and drop your campaign rules file (.txt, .pdf, .md) plus any given creator videos/logos—or paste the rules and click Auto-Extract.',
          '2. Click "Save & Open Clip Studio", then click "Auto-Find Clips" to transcribe footage, pick viral moments, and apply hooks, zooms, captions, or logo overlays.',
          '3. Review & approve exported MP4s in Publish Queue before posting to TikTok, Reels, or Shorts.',
          '4. Log your post links & views in Earnings to track expected payouts.',
          '',
          'Say "open new campaign" or paste your campaign rules right here and I can import it for you!',
        ].join('\n'),
        navigateTo: null,
      };
    }

    return {
      reply: [
        `You currently have ${campaigns.length} campaign(s), ${clips.length} clip(s), and ${queueCount} item(s) in Publish Queue.`,
        activeCamp
          ? `Active focus: "${activeCamp.name}" ($${activeCamp.payPer1kViews.toFixed(2)}/1k views, ${activeCamp.rules.length} checklist rules).`
          : '',
        clips.length === 0
          ? 'Next step: Open Clip Studio, import source footage, and click Auto-Find Clips to create ready-to-export 9:16 cuts.'
          : 'Next step: Preview hooks/zooms/captions in Clip Studio, export 9:16 MP4s, and move them to Publish Queue.',
      ]
        .filter(Boolean)
        .join('\n'),
      navigateTo: null,
    };
  }

  if (GREETING_ONLY_REGEX.test(message.trim())) {
    return {
      reply: [
        'Hi! I am your Whop Clipper Assistant.',
        'Ask me how to use any screen, hooks & zooms, campaign rules, or tell me to take an action like:',
        '• "Open New Campaign"',
        '• "Create a campaign from this brief: ..."',
        '• "Auto-find clips from my video"',
        '• "Apply punch-in zoom and hook to my latest clip"',
        '• "Log 12000 views for Cliphouse"',
      ].join('\n'),
      navigateTo: null,
    };
  }

  const ollamaHint = ollamaOnline
    ? 'Ask me anything about your campaigns, Clip Studio editing, Publish Queue, Earnings, or local setup.'
    : 'Local Ollama AI is currently offline, so I am running in built-in guide mode. Start Ollama locally (and pull a model like llama3.2 in Local Settings) for full conversational AI & hook drafting—or ask me to navigate, check campaigns, or create clips directly.';

  return {
    reply: `Inside Whop Clipper you currently have ${campaigns.length} campaign(s), ${clips.length} clip(s), and ${queueCount} queued post(s).\n${ollamaHint}`,
    navigateTo: null,
  };
}

export async function runScopedAppAssistant(input: AssistantChatInput): Promise<AssistantChatResult> {
  const message = typeof input.message === 'string' ? input.message.trim().slice(0, 6000) : '';
  const history = Array.isArray(input.history)
    ? input.history
        .filter(
          (m): m is AssistantChatMessage =>
            Boolean(m) &&
            (m.role === 'user' || m.role === 'assistant') &&
            typeof m.content === 'string' &&
            m.content.trim().length > 0
        )
        .slice(-8)
    : [];

  const campaigns = listCampaigns();
  const scope = evaluatePromptScope(message, history, campaigns);

  if (!scope.allowed) {
    return {
      reply: REFUSAL_MESSAGE,
      blocked: true,
      usedAi: false,
      modelUsed: '',
      mutatedWorkspace: false,
      navigateTo: null,
      actions: [],
    };
  }

  const summary = getDashboardSummary();
  const clips = listClips();
  const videos = listSourceVideos();
  const queueItems = listPublishQueueItems();
  const ledger = getEarningsLedger();
  const settings = getPublicLocalSettings();
  const ollama = await checkOllamaStatus();
  const activeSection: AssistantSectionTarget = input.activeSection || 'campaigns';

  // Fast greeting handling without waiting on local LLM
  if (scope.isGreeting) {
    const quick = tryDeterministicFallback(
      message,
      campaigns,
      clips,
      queueItems.length,
      ollama.online,
      input.selectedCampaignId
    );
    return {
      reply: quick.reply,
      blocked: false,
      usedAi: false,
      modelUsed: ollama.selectedModel || '',
      mutatedWorkspace: false,
      navigateTo: quick.navigateTo,
      actions: [],
    };
  }

  // Direct intent fallback when Ollama is offline or no model installed
  if (!ollama.online || !ollama.selectedModel) {
    const fallback = tryDeterministicFallback(
      message,
      campaigns,
      clips,
      queueItems.length,
      ollama.online,
      input.selectedCampaignId
    );

    const actions: AssistantActionLog[] = [];
    let mutatedWorkspace = false;
    let startedJob: { jobId: string; videoId: string } | null = null;
    let reply = fallback.reply;
    let navigateTo = fallback.navigateTo;

    if (fallback.action) {
      const exec = await executeAssistantAction(fallback.action, campaigns, input.selectedCampaignId);
      actions.push(exec.log);
      mutatedWorkspace = exec.mutated;
      startedJob = exec.startedJob ?? null;
      if (exec.navigateTo) navigateTo = exec.navigateTo;
      reply = exec.detailsText;
    }

    return {
      reply,
      blocked: false,
      usedAi: false,
      modelUsed: '',
      mutatedWorkspace,
      startedJob,
      navigateTo,
      actions,
    };
  }

  // Build compact workspace snapshot (no secrets/keys included)
  const snapshot = {
    currentScreen: activeSection,
    mediaMode: settings.mediaMode,
    whisperModel: settings.whisperModel,
    whisperDevice: settings.whisperDevice,
    whopApiConnected: settings.hasWhopApiKey,
    summary,
    campaigns: campaigns.slice(0, 12).map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status,
      payPer1kViews: c.payPer1kViews,
      budget: c.budget,
      deadline: c.deadline,
      allowedPlatforms: c.allowedPlatforms,
      materialsCount: c.materials.length,
      rules: c.rules.map((r) => `${r.isRequired ? '[Required]' : '[Optional]'} ${r.ruleText}`),
    })),
    sourceVideos: videos.slice(0, 8).map((v) => ({
      id: v.id,
      campaignId: v.campaignId,
      fileName: v.fileName,
      durationSeconds: v.durationSeconds,
      hasTranscript: v.segments.length > 0,
    })),
    clips: clips.slice(0, 10).map((cl) => ({
      id: cl.id,
      campaignId: cl.campaignId,
      title: cl.title,
      status: cl.status,
      startSeconds: cl.startSeconds,
      endSeconds: cl.endSeconds,
      captionsEnabled: cl.captionsEnabled,
    })),
    publishQueueCount: queueItems.length,
    earningsTotals: ledger.totals,
  };

  const systemPrompt = [
    'You are the built-in Whop Clipper Assistant running locally inside the Whop Clipper desktop app.',
    'STRICT SCOPE RULE: You ONLY help with tasks inside Whop Clipper—specifically: Campaigns (creating/importing briefs, Cliphouse/creator rules & materials), Clip Studio (source footage, Whisper transcription, 1-click Auto-Find Clips, timestamps, 9:16 FFmpeg export, on-screen hook banners, slow-push & punch-in zooms, split-screen facecam, campaign logo overlays, captions, silence trim, viral hooks), Publish Queue (reviewing, approving, drafting captions/tags, posting), Earnings (logging views/payouts, CSV export), and Local Settings (FFmpeg, faster-whisper GPU/CPU, yt-dlp, Ollama, Hermes/Claude/Cursor MCP).',
    'If the user prompt is unrelated to Whop Clipper (general chat, trivia, math, recipes, coding tutorials, weather, creative writing, etc.), set "offTopic": true and reply with the refusal sentence.',
    'Keep replies practical, concise, step-by-step, and grounded ONLY in the live workspace snapshot below.',
    'Reply strictly as valid JSON with this shape:',
    '{',
    '  "offTopic": false,',
    '  "reply": "helpful plain-text answer for the user",',
    '  "navigateTo": null | "campaigns" | "clip-studio" | "publish-queue" | "earnings" | "new-campaign" | "local-settings" | "help",',
    '  "action": null | {',
    '    "tool": "create_campaign_from_brief" | "add_campaign_rules" | "create_clip" | "apply_clip_effects" | "auto_find_clips" | "draft_hooks_and_caption" | "queue_clip_for_publish" | "log_earnings" | "navigate_to",',
    '    "args": { ... }',
    '  }',
    '}',
    'Only include "action" when the user clearly wants you to perform an action right now. For how-to or capability questions, set "action": null and give a direct answer in "reply".',
    `Live Workspace Snapshot:\n${JSON.stringify(snapshot)}`,
  ].join('\n');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);

  try {
    const res = await fetch(`${ollama.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: ollama.selectedModel,
        stream: false,
        format: 'json',
        messages: [
          { role: 'system', content: systemPrompt },
          ...history.map((h) => ({ role: h.role, content: h.content.slice(0, 1200) })),
          { role: 'user', content: message },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`Ollama returned HTTP ${res.status}`);
    }

    const payload = (await res.json()) as { message?: { content?: string } };
    const raw = (payload.message?.content || '')
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    let parsed: {
      offTopic?: boolean;
      reply?: string;
      answer?: string;
      response?: string;
      message?: string;
      text?: string;
      navigateTo?: unknown;
      action?: { tool?: unknown; args?: unknown } | null;
    } = {};

    try {
      parsed = JSON.parse(raw);
    } catch {
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          parsed = JSON.parse(jsonMatch[0]);
        } catch {
          parsed = { offTopic: false, reply: raw };
        }
      } else {
        parsed = { offTopic: false, reply: raw };
      }
    }

    if (parsed.offTopic === true) {
      return {
        reply: REFUSAL_MESSAGE,
        blocked: true,
        usedAi: true,
        modelUsed: ollama.selectedModel,
        mutatedWorkspace: false,
        navigateTo: null,
        actions: [],
      };
    }

    const recoveredReply = [parsed.reply, parsed.answer, parsed.response, parsed.message, parsed.text]
      .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    let reply = recoveredReply ? recoveredReply.trim() : '';
    let navigateTo = normalizeUiTarget(parsed.navigateTo);
    let mutatedWorkspace = false;
    let startedJob: { jobId: string; videoId: string } | null = null;
    const actions: AssistantActionLog[] = [];

    if (parsed.action && typeof parsed.action.tool === 'string' && parsed.action.tool.trim()) {
      const exec = await executeAssistantAction(
        {
          tool: parsed.action.tool.trim(),
          args:
            parsed.action.args && typeof parsed.action.args === 'object'
              ? (parsed.action.args as Record<string, unknown>)
              : {},
        },
        campaigns,
        input.selectedCampaignId
      );
      actions.push(exec.log);
      mutatedWorkspace = exec.mutated;
      startedJob = exec.startedJob ?? null;
      if (exec.navigateTo) {
        navigateTo = exec.navigateTo;
      }
      if (!reply) {
        reply = exec.detailsText;
      } else if (exec.detailsText && !reply.includes(exec.detailsText)) {
        reply = `${reply}\n\n${exec.detailsText}`;
      }
    }

    if (!reply) {
      const fb = tryDeterministicFallback(
        message,
        campaigns,
        clips,
        queueItems.length,
        true,
        input.selectedCampaignId
      );
      reply = fb.reply;
    }

    return {
      reply,
      blocked: false,
      usedAi: true,
      modelUsed: ollama.selectedModel,
      mutatedWorkspace,
      startedJob,
      navigateTo,
      actions,
    };
  } catch {
    const fallback = tryDeterministicFallback(
      message,
      campaigns,
      clips,
      queueItems.length,
      ollama.online,
      input.selectedCampaignId
    );
    return {
      reply: fallback.reply,
      blocked: false,
      usedAi: false,
      modelUsed: ollama.selectedModel,
      mutatedWorkspace: false,
      navigateTo: fallback.navigateTo,
      actions: [],
    };
  } finally {
    clearTimeout(timeout);
  }
}
