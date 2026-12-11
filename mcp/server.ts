import fs from 'fs';
import path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  buildEarningsCsv,
  closeDb,
  createCampaign,
  createSubmission,
  getDashboardSummary,
  getDb,
  getEarningsLedger,
  listCampaigns,
  listClips,
  listPublishQueueItems,
  validateCampaignInput,
} from '../server/db.ts';
import { getDataDir } from '../server/paths.ts';
import { ALL_PLATFORMS, type Platform, type SubmissionStatus } from '../src/types/clipper.ts';

function resolveMcpDataDir(): void {
  if (process.env.WHOP_CLIPPER_DATA_DIR?.trim()) {
    return;
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    const winUserData = path.join(process.env.APPDATA, 'Whop Clipper');
    if (fs.existsSync(path.join(winUserData, 'whop-clipper.db'))) {
      process.env.WHOP_CLIPPER_DATA_DIR = winUserData;
    }
  }
}

resolveMcpDataDir();
getDb();

const server = new McpServer({
  name: 'whop-clipper',
  version: '1.0.0',
});

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: message,
      },
    ],
  };
}

server.registerResource(
  'workspace-overview',
  'whop-clipper://workspace/overview',
  {
    title: 'Whop Clipper Workspace Overview',
    description: 'Live snapshot of campaigns, clips, and earnings totals from the local SQLite database.',
    mimeType: 'application/json',
  },
  async (uri) => {
    const summary = getDashboardSummary();
    const campaigns = listCampaigns().map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status,
      payPer1kViews: c.payPer1kViews,
      budget: c.budget,
      remainingBudget: Math.max(0, Math.round((c.budget - c.receivedEarnings - c.expectedEarnings) * 100) / 100),
      deadline: c.deadline,
      allowedPlatforms: c.allowedPlatforms,
    }));
    const ledger = getEarningsLedger();

    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              dataDir: getDataDir(),
              summary,
              campaigns,
              earningsTotals: ledger.totals,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  'get_workspace_summary',
  {
    title: 'Get Workspace Summary',
    description: 'Returns active campaign counts, clips in progress, total views, and expected/received earnings.',
  },
  async () => {
    return jsonResult({
      dataDir: getDataDir(),
      summary: getDashboardSummary(),
    });
  }
);

server.registerTool(
  'list_campaigns',
  {
    title: 'List Campaigns',
    description: 'Lists Whop clipping campaigns stored in the local database, including computed remaining budget.',
    inputSchema: {
      status: z.enum(['all', 'active', 'paused', 'completed']).optional().describe('Optional campaign status filter.'),
    },
  },
  async ({ status }) => {
    const filterStatus = status ?? 'all';
    const campaigns = listCampaigns()
      .filter((c) => filterStatus === 'all' || c.status === filterStatus)
      .map((c) => ({
        ...c,
        remainingBudget: Math.max(0, Math.round((c.budget - c.receivedEarnings - c.expectedEarnings) * 100) / 100),
      }));

    return jsonResult({ count: campaigns.length, campaigns });
  }
);

server.registerTool(
  'create_campaign',
  {
    title: 'Create Campaign',
    description: 'Creates a new Whop clipping campaign record in the local database.',
    inputSchema: {
      name: z.string().min(1).max(140).describe('Campaign title'),
      link: z.string().url().describe('Whop campaign URL (http/https)'),
      payPer1kViews: z.number().min(0).max(10000).describe('Payout rate in USD per 1,000 views'),
      budget: z.number().min(0).max(100000000).describe('Total campaign budget in USD'),
      allowedPlatforms: z
        .array(z.enum(['TikTok', 'YouTube Shorts', 'Instagram Reels', 'X']))
        .min(1)
        .describe('Platforms accepted for this campaign'),
      deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Campaign deadline formatted YYYY-MM-DD'),
      sourceFootageLink: z.string().optional().describe('Optional URL to raw source footage'),
      status: z.enum(['active', 'paused', 'completed']).optional().describe('Initial status (defaults to active)'),
      rules: z
        .array(
          z.object({
            ruleText: z.string().min(1).max(300),
            isRequired: z.boolean().optional(),
          })
        )
        .optional()
        .describe('Optional campaign compliance checklist rules'),
    },
  },
  async (args) => {
    const validated = validateCampaignInput({
      name: args.name,
      link: args.link,
      payPer1kViews: args.payPer1kViews,
      budget: args.budget,
      allowedPlatforms: args.allowedPlatforms,
      deadline: args.deadline,
      sourceFootageLink: args.sourceFootageLink ?? '',
      status: args.status ?? 'active',
      rules: (args.rules ?? []).map((r) => ({
        ruleText: r.ruleText,
        isRequired: r.isRequired ?? true,
      })),
    });

    if (!validated.ok) {
      return errorResult(validated.error);
    }

    const created = createCampaign(validated.data);
    return jsonResult({ campaign: created });
  }
);

server.registerTool(
  'list_clips',
  {
    title: 'List Clips',
    description: 'Lists clips created in Clip Studio with trim boundaries, crop focus, caption settings, and rule checklist state.',
    inputSchema: {
      campaignId: z.string().optional().describe('Optional campaign ID to filter clips.'),
    },
  },
  async ({ campaignId }) => {
    const clips = listClips(campaignId);
    return jsonResult({ count: clips.length, clips });
  }
);

server.registerTool(
  'list_publish_queue',
  {
    title: 'List Publish Queue',
    description: 'Lists scheduled clips in the publishing review and manual posting queue.',
    inputSchema: {
      reviewStatus: z
        .enum(['all', 'pending_review', 'approved', 'posted'])
        .optional()
        .describe('Optional queue review status filter.'),
    },
  },
  async ({ reviewStatus }) => {
    const filter = reviewStatus ?? 'all';
    const items = listPublishQueueItems().filter(
      (item) => filter === 'all' || item.reviewStatus === filter
    );
    return jsonResult({ count: items.length, items });
  }
);

server.registerTool(
  'get_earnings_ledger',
  {
    title: 'Get Earnings Ledger',
    description: 'Returns logged post submissions, view/payout totals, and breakdowns by campaign, platform, and month.',
    inputSchema: {
      campaignId: z.string().optional().describe('Optional campaign ID or "all".'),
      platform: z
        .enum(['All', 'TikTok', 'YouTube Shorts', 'Instagram Reels', 'X'])
        .optional()
        .describe('Optional platform filter.'),
      status: z.enum(['all', 'pending', 'approved', 'rejected']).optional().describe('Optional payout status filter.'),
      month: z.string().optional().describe('Optional YYYY-MM month filter or "all".'),
    },
  },
  async ({ campaignId, platform, status, month }) => {
    const ledger = getEarningsLedger({
      campaignId: campaignId || 'all',
      platform: (platform && (platform === 'All' || ALL_PLATFORMS.includes(platform as Platform))
        ? platform
        : 'All') as Platform | 'All',
      status: (status || 'all') as SubmissionStatus | 'all',
      month: month || 'all',
    });
    return jsonResult(ledger);
  }
);

server.registerTool(
  'log_submission_earnings',
  {
    title: 'Log Submission Earnings',
    description: 'Logs a posted clip submission with views and payout status in the local earnings ledger.',
    inputSchema: {
      campaignId: z.string().min(1).describe('Existing campaign ID'),
      postTitle: z.string().min(1).max(140).describe('Title of the posted clip'),
      postUrl: z.string().optional().describe('Live URL of the posted clip (http/https)'),
      platform: z
        .enum(['TikTok', 'YouTube Shorts', 'Instagram Reels', 'X'])
        .describe('Platform where the clip was posted'),
      postedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Posted date formatted YYYY-MM-DD'),
      views: z.number().min(0).describe('Current view count'),
      status: z.enum(['pending', 'approved', 'rejected']).describe('Payout review status'),
      payout: z.number().min(0).describe('Payout amount in USD'),
      notes: z.string().optional().describe('Optional notes'),
    },
  },
  async (args) => {
    try {
      const submission = createSubmission({
        campaignId: args.campaignId,
        postTitle: args.postTitle,
        postUrl: args.postUrl ?? '',
        platform: args.platform,
        postedDate: args.postedDate,
        views: args.views,
        status: args.status,
        payout: args.payout,
        notes: args.notes ?? '',
      });
      return jsonResult({ submission });
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : 'Failed to log submission.');
    }
  }
);

server.registerTool(
  'export_earnings_csv',
  {
    title: 'Export Earnings CSV',
    description: 'Generates an RFC-4180 CSV export of logged earnings submissions matching optional filters.',
    inputSchema: {
      campaignId: z.string().optional(),
      platform: z.enum(['All', 'TikTok', 'YouTube Shorts', 'Instagram Reels', 'X']).optional(),
      status: z.enum(['all', 'pending', 'approved', 'rejected']).optional(),
      month: z.string().optional(),
    },
  },
  async ({ campaignId, platform, status, month }) => {
    const ledger = getEarningsLedger({
      campaignId: campaignId || 'all',
      platform: (platform || 'All') as Platform | 'All',
      status: (status || 'all') as SubmissionStatus | 'all',
      month: month || 'all',
    });
    const csv = buildEarningsCsv(ledger.submissions);
    return {
      content: [
        {
          type: 'text' as const,
          text: csv,
        },
      ],
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[whop-clipper-mcp] Stdio server listening (dataDir: ${getDataDir()})`);
}

function shutdown() {
  closeDb();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('end', () => {
  closeDb();
});

main().catch((err) => {
  console.error('[whop-clipper-mcp] Fatal startup error:', err);
  closeDb();
  process.exit(1);
});
