import { execFile } from 'child_process';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import type { AddressInfo } from 'net';
import path from 'path';
import { promisify } from 'util';
import {
  buildEarningsCsv,
  createCampaign,
  createClip,
  createPublishQueueItem,
  createSourceVideo,
  createSubmission,
  deleteCampaign,
  deleteClip,
  deletePublishQueueItem,
  deleteSourceVideo,
  deleteSubmission,
  exportWorkspaceBackup,
  getCampaignById,
  getClipById,
  getDashboardSummary,
  getDb,
  getEarningsLedger,
  getPublishQueueItemById,
  getSourceVideoById,
  isClipMockTranscript,
  listCampaigns,
  listClips,
  listPublishQueueItems,
  listSourceVideos,
  markClipExported,
  markPublishQueueItemPosted,
  MOCK_TRANSCRIPT_BLOCK_ERROR,
  restoreWorkspaceBackup,
  saveSourceVideoTranscript,
  setClipRuleChecked,
  setPublishQueueApproval,
  updateCampaign,
  updateClip,
  updatePublishQueueItem,
  updateSourceVideoTerms,
  updateSubmission,
  validateCampaignInput,
  validateCampaignUpdateInput,
} from './server/db.ts';
import { clampCandidateEditWindow, parseCampaignLengthBounds } from './src/shared/clipRules.ts';
import { runScopedAppAssistant } from './server/integrations/appAssistant.ts';
import {
  applyTranscriptCorrections,
  autoEditExistingClip,
  autoEditFromCandidate,
  buildPostingPackForClips,
  dedupeTermsCsv,
  extractCampaignGlossary,
} from './server/integrations/autoEditService.ts';
import {
  cancelAutoFindJob,
  getAutoFindJob,
  listAutoFindJobs,
  startAutoFindJob,
} from './server/integrations/autoFindService.ts';
import { extractWordsFromSegments, refineClipBoundaries } from './server/integrations/boundaryService.ts';
import { parseCampaignBrief } from './server/integrations/campaignParser.ts';
import { runPostExportFinalCheck } from './server/integrations/finalCheckService.ts';
import { suggestKeyMomentForClip } from './server/integrations/keyMomentService.ts';
import { getMcpConnectionInfo, installMcpClientConfig } from './server/integrations/mcpInstaller.ts';
import {
  checkOllamaStatus,
  generateClipHooksAndCaption,
} from './server/integrations/ollamaAi.ts';
import { inspectWhopCampaignUrl, syncWhopApiCampaigns } from './server/integrations/whopApi.ts';
import { getMediaServices } from './server/media/index.ts';
import {
  inspectLocalMediaFile,
  previewSilenceTrim,
  renderCroppedFramingPreview,
} from './server/media/localCliAdapter.ts';
import {
  buildExportBaseName,
  resolvePublishQueueArtifactPaths,
} from './server/media/naming.ts';
import { isLoopbackHostHeader, isLoopbackRemoteAddress, isValidOverlayImageExtension } from './server/security.ts';
import { getPublicLocalSettings, updateLocalSettings } from './server/settings.ts';
import {
  ALL_PLATFORMS,
  type AssistantChatMessage,
  type AssistantSectionTarget,
  type CaptionStyle,
  type Clip,
  type ClipStatus,
  type CropFocus,
  type ExportManifest,
  type KeyMomentSlowMo,
  type LocalSettingsUpdate,
  type McpInstallTarget,
  type Platform,
  type PublishQueueArtifactsResult,
  type SubmissionStatus,
  type VideoLayoutMode,
  type VideoTypeOption,
  type VideoZoomMode,
} from './src/types/clipper.ts';

const execFileAsync = promisify(execFile);

dotenv.config();

export function createApp(options: { localOnly?: boolean } = {}) {
  const app = express();

  // DNS rebinding guard: a hostile domain pointed at 127.0.0.1 still sends its own Host header.
  if (options.localOnly) {
    app.use((req, res, next) => {
      if (!isLoopbackHostHeader(req.headers.host)) {
        res.status(403).json({ error: 'Whop Clipper only answers requests addressed to localhost.' });
        return;
      }
      next();
    });
  }
  app.use(express.json({ limit: '16mb' }));

  // Embedded desktop loopback guard: reject external LAN/WAN peers when running inside Electron
  app.use('/api', (req, res, next) => {
    if (process.env.WHOP_CLIPPER_EMBEDDED === '1' && !isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: 'Local desktop API only accepts loopback connections.' });
      return;
    }
    next();
  });

  // Same-origin / CSRF guard on mutating API calls (blocks malicious third-party websites calling 127.0.0.1)
  app.use('/api', (req, res, next) => {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      next();
      return;
    }

    const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const refererHeader = typeof req.headers.referer === 'string' ? req.headers.referer.trim() : '';
    const hasCustomClientHeader = req.headers['x-whop-clipper-client'] === '1';

    if (originHeader) {
      if (originHeader === 'null') {
        if (!hasCustomClientHeader) {
          res.status(403).json({ error: 'Blocked cross-origin request to local Whop Clipper API.' });
          return;
        }
      } else {
        try {
          const originHost = new URL(originHeader).host.toLowerCase();
          if (hostHeader && originHost !== hostHeader) {
            res.status(403).json({ error: 'Blocked cross-origin request to local Whop Clipper API.' });
            return;
          }
        } catch {
          res.status(403).json({ error: 'Blocked malformed Origin header.' });
          return;
        }
      }
    } else if (refererHeader) {
      try {
        const refererHost = new URL(refererHeader).host.toLowerCase();
        if (hostHeader && refererHost !== hostHeader) {
          res.status(403).json({ error: 'Blocked cross-origin request to local Whop Clipper API.' });
          return;
        }
      } catch {
        res.status(403).json({ error: 'Blocked malformed Referer header.' });
        return;
      }
    }

    next();
  });

  // Initialize local SQLite database
  getDb();

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, stage: 5 });
  });

  app.get('/api/dashboard', (_req, res) => {
    try {
      res.json(getDashboardSummary());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load dashboard summary.' });
    }
  });

  // -------------------------------------------------------------------------
  // Stage 1: Campaigns
  // -------------------------------------------------------------------------

  app.get('/api/campaigns', (_req, res) => {
    try {
      res.json({ campaigns: listCampaigns() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load campaigns.' });
    }
  });

  app.get('/api/campaigns/:id', (req, res) => {
    try {
      const campaign = getCampaignById(req.params.id);
      if (!campaign) {
        res.status(404).json({ error: 'Campaign not found.' });
        return;
      }
      res.json({ campaign });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load campaign.' });
    }
  });

  app.post('/api/campaigns', (req, res) => {
    try {
      const validation = validateCampaignInput(req.body);
      if (!validation.ok) {
        res.status(400).json({ error: validation.error });
        return;
      }
      const campaign = createCampaign(validation.data);
      res.status(201).json({ campaign });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create campaign.' });
    }
  });

  app.put('/api/campaigns/:id', (req, res) => {
    try {
      const existing = getCampaignById(req.params.id);
      if (!existing) {
        res.status(404).json({ error: 'Campaign not found.' });
        return;
      }
      const validation = validateCampaignUpdateInput(req.body, existing);
      if (!validation.ok) {
        res.status(400).json({ error: validation.error });
        return;
      }
      const updated = updateCampaign(req.params.id, validation.data);
      if (!updated) {
        res.status(404).json({ error: 'Campaign not found.' });
        return;
      }
      res.json({ campaign: updated });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update campaign.' });
    }
  });

  app.delete('/api/campaigns/:id', (req, res) => {
    try {
      const deleted = deleteCampaign(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: 'Campaign not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete campaign.' });
    }
  });

  // -------------------------------------------------------------------------
  // Stage 2: Source Videos, Transcription & Clips
  // -------------------------------------------------------------------------

  app.get('/api/videos', (_req, res) => {
    try {
      res.json({ videos: listSourceVideos() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load imported videos.' });
    }
  });

  app.post('/api/videos/import', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
      const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : '';
      const campaignId = typeof body.campaignId === 'string' && body.campaignId.trim() ? body.campaignId.trim() : null;

      if (!fileName && !filePath) {
        res.status(400).json({ error: 'Provide a video file or local file path.' });
        return;
      }

      if (campaignId && !getCampaignById(campaignId)) {
        res.status(400).json({ error: 'Selected campaign does not exist.' });
        return;
      }

      const { mediaProcessor } = getMediaServices();
      const targetForProbe = filePath || fileName;
      const probe = await mediaProcessor.probeVideo(targetForProbe, {
        durationSeconds: Number(body.durationSeconds) || undefined,
        width: Number(body.width) || undefined,
        height: Number(body.height) || undefined,
        fps: Number(body.fps) || undefined,
      });

      if (!probe.available) {
        res.status(400).json({ error: probe.notes });
        return;
      }

      const video = createSourceVideo({
        campaignId,
        fileName: fileName || probe.fileName,
        filePath: filePath || fileName || probe.fileName,
        durationSeconds: probe.durationSeconds ?? null,
        width: probe.width ?? null,
        height: probe.height ?? null,
        fps: probe.fps ?? null,
        adapterMode: probe.adapter,
      });

      res.status(201).json({ video, probe });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to import video.' });
    }
  });

  app.put('/api/videos/:id/terms', (req, res) => {
    try {
      const body = (req.body ?? {}) as { termsJargon?: unknown };
      const rawTerms = typeof body.termsJargon === 'string' ? body.termsJargon : '';
      const termsJargon = dedupeTermsCsv(rawTerms);
      const updated = updateSourceVideoTerms(req.params.id, termsJargon);
      if (!updated) {
        res.status(404).json({ error: 'Imported video not found.' });
        return;
      }
      res.json({ video: updated });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save terms & jargon.' });
    }
  });

  app.post('/api/videos/:id/transcribe', async (req, res) => {
    try {
      const video = getSourceVideoById(req.params.id);
      if (!video) {
        res.status(404).json({ error: 'Imported video not found.' });
        return;
      }

      const body = (req.body ?? {}) as { termsJargon?: unknown; videoType?: unknown };
      const bodyTerms = typeof body.termsJargon === 'string' ? body.termsJargon.trim() : undefined;
      const rawType = typeof body.videoType === 'string' ? body.videoType.trim().toLowerCase() : 'auto';
      const videoType: VideoTypeOption =
        rawType === 'sports' || rawType === 'talking' || rawType === 'gaming' || rawType === 'other'
          ? rawType
          : 'auto';

      const settings = getPublicLocalSettings();
      const campaign = video.campaignId ? getCampaignById(video.campaignId) : null;
      const videoOnlyTerms = dedupeTermsCsv(bodyTerms !== undefined ? bodyTerms : video.termsJargon || '');
      const combinedTermsJargon = dedupeTermsCsv(campaign?.termsJargon, videoOnlyTerms);
      const glossary = extractCampaignGlossary(
        campaign
          ? {
              name: campaign.name,
              termsJargon: combinedTermsJargon,
              rules: campaign.rules,
            }
          : videoOnlyTerms
            ? { termsJargon: videoOnlyTerms }
            : null
      );

      const { transcriber } = getMediaServices();
      const result = await transcriber.transcribeAndSuggestSegments({
        audioOrVideoPath: video.filePath || video.fileName,
        model: settings.whisperModel,
        preferredDevice: settings.whisperDevice,
        durationHintSeconds: video.durationSeconds ?? undefined,
        terms: glossary,
        termsJargon: combinedTermsJargon,
        videoType,
        cacheDir: settings.whisperCacheDir,
      });

      // Apply campaign dictionary + brand corrections on transcript text ONLY (preserving word timings)
      const cleanedSegments = result.segments.map((seg) => ({
        ...seg,
        transcript: applyTranscriptCorrections(seg.transcript, glossary, campaign?.correctionsDictionary),
      }));

      const updated = saveSourceVideoTranscript(
        video.id,
        cleanedSegments,
        result.deviceUsed,
        result.adapter,
        videoOnlyTerms,
        result.isMock
      );

      res.json({
        video: updated,
        transcription: {
          ...result,
          segments: cleanedSegments,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Transcription failed.' });
    }
  });

  app.post('/api/videos/:id/auto-find/start', (req, res) => {
    try {
      const body = (req.body ?? {}) as { campaignId?: unknown; videoType?: unknown };
      const rawType = typeof body.videoType === 'string' ? body.videoType.trim().toLowerCase() : 'auto';
      const videoType: VideoTypeOption =
        rawType === 'sports' || rawType === 'talking' || rawType === 'gaming' || rawType === 'other'
          ? rawType
          : 'auto';
      const job = startAutoFindJob({
        videoId: req.params.id,
        campaignId: typeof body.campaignId === 'string' ? body.campaignId : null,
        videoType,
      });
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start Auto-Find Clips.' });
    }
  });

  app.get('/api/videos/auto-find/jobs', (_req, res) => {
    res.json({ jobs: listAutoFindJobs() });
  });

  app.get('/api/videos/auto-find/jobs/:jobId', (req, res) => {
    const job = getAutoFindJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Auto-Find job not found.' });
      return;
    }
    res.json({ job });
  });

  app.post('/api/videos/auto-find/jobs/:jobId/cancel', (req, res) => {
    const job = cancelAutoFindJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Auto-Find job not found.' });
      return;
    }
    res.json({ job });
  });

  app.post('/api/videos/download', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const url = typeof body.url === 'string' ? body.url.trim() : '';
      const campaignId = typeof body.campaignId === 'string' && body.campaignId.trim() ? body.campaignId.trim() : null;

      if (!url) {
        res.status(400).json({ error: 'Provide a footage URL to download.' });
        return;
      }
      if (campaignId && !getCampaignById(campaignId)) {
        res.status(400).json({ error: 'Selected campaign does not exist.' });
        return;
      }

      const { mediaProcessor } = getMediaServices();
      const download = await mediaProcessor.downloadFootage(url);
      const probe = await mediaProcessor.probeVideo(download.filePath);

      const video = createSourceVideo({
        campaignId,
        fileName: download.fileName,
        filePath: download.filePath,
        durationSeconds: probe.durationSeconds ?? null,
        width: probe.width ?? null,
        height: probe.height ?? null,
        fps: probe.fps ?? null,
        adapterMode: download.adapter,
      });

      res.status(201).json({ video, download, probe });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to download source footage.' });
    }
  });

  app.get('/api/videos/:id/stream', (req, res) => {
    try {
      const video = getSourceVideoById(req.params.id);
      if (!video || !video.filePath) {
        res.status(404).json({ error: 'Video file not available on disk.' });
        return;
      }

      const resolved = path.resolve(video.filePath);
      const ext = path.extname(resolved).toLowerCase();
      const mimeByExt: Record<string, string> = {
        '.mp4': 'video/mp4',
        '.m4v': 'video/mp4',
        '.mov': 'video/quicktime',
        '.webm': 'video/webm',
        '.mkv': 'video/x-matroska',
      };
      const mimeType = mimeByExt[ext];
      if (!mimeType || !fs.existsSync(resolved)) {
        res.status(404).json({ error: 'Local video file not found for streaming.' });
        return;
      }

      const stat = fs.statSync(resolved);
      if (!stat.isFile()) {
        res.status(404).json({ error: 'Local video target is not a regular file.' });
        return;
      }
      const fileSize = stat.size;
      const range = req.headers.range;

      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (!match) {
          res.status(416).end();
          return;
        }
        const start = Number(match[1]);
        const end = match[2] ? Math.min(fileSize - 1, Number(match[2])) : fileSize - 1;
        if (start >= fileSize || start > end) {
          res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
          return;
        }
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': mimeType,
        });
        fs.createReadStream(resolved, { start, end }).pipe(res);
      } else {
        res.writeHead(200, {
          'Content-Length': fileSize,
          'Accept-Ranges': 'bytes',
          'Content-Type': mimeType,
        });
        fs.createReadStream(resolved).pipe(res);
      }
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to stream local video.' });
    }
  });

  app.delete('/api/videos/:id', (req, res) => {
    try {
      const ok = deleteSourceVideo(req.params.id);
      if (!ok) {
        res.status(404).json({ error: 'Imported video not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete imported video.' });
    }
  });

  app.get('/api/clips', (req, res) => {
    try {
      const campaignId = typeof req.query.campaignId === 'string' ? req.query.campaignId : undefined;
      res.json({ clips: listClips(campaignId) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load clips.' });
    }
  });

  app.post('/api/clips', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const campaignId = typeof body.campaignId === 'string' ? body.campaignId.trim() : '';
      const title = typeof body.title === 'string' ? body.title.trim() : '';

      if (!campaignId) {
        res.status(400).json({ error: 'Campaign is required for every clip.' });
        return;
      }
      if (!title) {
        res.status(400).json({ error: 'Clip title is required.' });
        return;
      }

      const validStyles: CaptionStyle[] = ['bold-bottom', 'center-highlight', 'word-highlight', 'minimal-clean'];
      const validCrops: CropFocus[] = ['left', 'center', 'right'];
      const validZooms: VideoZoomMode[] = ['none', 'slow-push', 'punch-in'];
      const validLayouts: VideoLayoutMode[] = ['single', 'split-screen'];
      const captionStyle = validStyles.includes(body.captionStyle as CaptionStyle)
        ? (body.captionStyle as CaptionStyle)
        : 'bold-bottom';
      const cropFocus = validCrops.includes(body.cropFocus as CropFocus)
        ? (body.cropFocus as CropFocus)
        : 'center';
      const zoomMode = validZooms.includes(body.zoomMode as VideoZoomMode)
        ? (body.zoomMode as VideoZoomMode)
        : 'none';
      const layoutMode = validLayouts.includes(body.layoutMode as VideoLayoutMode)
        ? (body.layoutMode as VideoLayoutMode)
        : 'single';
      const overlayAssetPath = typeof body.overlayAssetPath === 'string' ? body.overlayAssetPath.trim() : '';
      if (!isValidOverlayImageExtension(overlayAssetPath)) {
        res.status(400).json({ error: 'Overlay logo/watermark must be a .png, .jpg, .jpeg, or .webp file.' });
        return;
      }

      const kmSlowMo: KeyMomentSlowMo =
        body.keyMomentSlowMo === 0.75 || body.keyMomentSlowMo === 0.5 ? body.keyMomentSlowMo : 1;

      const clip = createClip({
        campaignId,
        sourceVideoId: typeof body.sourceVideoId === 'string' ? body.sourceVideoId : null,
        title,
        sourceFileName: typeof body.sourceFileName === 'string' ? body.sourceFileName : '',
        sourceFilePath: typeof body.sourceFilePath === 'string' ? body.sourceFilePath : '',
        sourceDuration:
          Number(body.sourceDuration) > 0 && Number.isFinite(Number(body.sourceDuration))
            ? Number(body.sourceDuration)
            : null,
        startSeconds: Number(body.startSeconds) || 0,
        endSeconds: Number(body.endSeconds) || 30,
        transcriptText: typeof body.transcriptText === 'string' ? body.transcriptText : '',
        captionStyle,
        captionsEnabled: body.captionsEnabled !== false,
        cropFocus,
        cropFocusX:
          body.cropFocusX !== undefined && body.cropFocusX !== null && Number.isFinite(Number(body.cropFocusX))
            ? Number(body.cropFocusX)
            : undefined,
        trimSilence: body.trimSilence === true,
        hookText: typeof body.hookText === 'string' ? body.hookText.slice(0, 90) : '',
        postCaption: typeof body.postCaption === 'string' ? body.postCaption.slice(0, 800) : '',
        zoomMode,
        layoutMode,
        overlayAssetPath,
        loudnessNormalize: body.loudnessNormalize !== false,
        keyMomentStart: body.keyMomentStart !== undefined && body.keyMomentStart !== null ? Number(body.keyMomentStart) : null,
        keyMomentEnd: body.keyMomentEnd !== undefined && body.keyMomentEnd !== null ? Number(body.keyMomentEnd) : null,
        keyMomentSlowMo: kmSlowMo,
        keyMomentZoom: body.keyMomentZoom === true,
        zoomCenterX: body.zoomCenterX !== undefined ? Number(body.zoomCenterX) : 0.5,
        zoomCenterY: body.zoomCenterY !== undefined ? Number(body.zoomCenterY) : 0.5,
      });

      res.status(201).json({ clip });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create clip.';
      const status =
        msg.includes('campaign does not exist') || msg === MOCK_TRANSCRIPT_BLOCK_ERROR ? 400 : 500;
      res.status(status).json({ error: msg });
    }
  });

  app.put('/api/clips/:id', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const validStyles: CaptionStyle[] = ['bold-bottom', 'center-highlight', 'word-highlight', 'minimal-clean'];
      const validCrops: CropFocus[] = ['left', 'center', 'right'];
      const validZooms: VideoZoomMode[] = ['none', 'slow-push', 'punch-in'];
      const validLayouts: VideoLayoutMode[] = ['single', 'split-screen'];
      const validStatuses: ClipStatus[] = ['in_progress', 'ready', 'posted'];

      let nextOverlayAssetPath: string | undefined;
      if (typeof body.overlayAssetPath === 'string') {
        const trimmedOverlay = body.overlayAssetPath.trim();
        if (!isValidOverlayImageExtension(trimmedOverlay)) {
          res.status(400).json({ error: 'Overlay logo/watermark must be a .png, .jpg, .jpeg, or .webp file.' });
          return;
        }
        nextOverlayAssetPath = trimmedOverlay;
      }

      const updated = updateClip(req.params.id, {
        title: typeof body.title === 'string' ? body.title : undefined,
        startSeconds: body.startSeconds !== undefined ? Number(body.startSeconds) : undefined,
        endSeconds: body.endSeconds !== undefined ? Number(body.endSeconds) : undefined,
        transcriptText: typeof body.transcriptText === 'string' ? body.transcriptText : undefined,
        captionStyle: validStyles.includes(body.captionStyle as CaptionStyle)
          ? (body.captionStyle as CaptionStyle)
          : undefined,
        captionsEnabled: typeof body.captionsEnabled === 'boolean' ? body.captionsEnabled : undefined,
        cropFocus: validCrops.includes(body.cropFocus as CropFocus)
          ? (body.cropFocus as CropFocus)
          : undefined,
        cropFocusX:
          body.cropFocusX !== undefined && body.cropFocusX !== null && Number.isFinite(Number(body.cropFocusX))
            ? Number(body.cropFocusX)
            : undefined,
        trimSilence: typeof body.trimSilence === 'boolean' ? body.trimSilence : undefined,
        hookText: typeof body.hookText === 'string' ? body.hookText.slice(0, 90) : undefined,
        postCaption: typeof body.postCaption === 'string' ? body.postCaption.slice(0, 800) : undefined,
        zoomMode: validZooms.includes(body.zoomMode as VideoZoomMode)
          ? (body.zoomMode as VideoZoomMode)
          : undefined,
        layoutMode: validLayouts.includes(body.layoutMode as VideoLayoutMode)
          ? (body.layoutMode as VideoLayoutMode)
          : undefined,
        overlayAssetPath: nextOverlayAssetPath,
        loudnessNormalize: typeof body.loudnessNormalize === 'boolean' ? body.loudnessNormalize : undefined,
        keyMomentStart:
          body.keyMomentStart === null
            ? null
            : body.keyMomentStart !== undefined
              ? Number(body.keyMomentStart)
              : undefined,
        keyMomentEnd:
          body.keyMomentEnd === null
            ? null
            : body.keyMomentEnd !== undefined
              ? Number(body.keyMomentEnd)
              : undefined,
        keyMomentSlowMo:
          body.keyMomentSlowMo === 1 || body.keyMomentSlowMo === 0.75 || body.keyMomentSlowMo === 0.5
            ? body.keyMomentSlowMo
            : undefined,
        keyMomentZoom: typeof body.keyMomentZoom === 'boolean' ? body.keyMomentZoom : undefined,
        zoomCenterX: body.zoomCenterX !== undefined ? Number(body.zoomCenterX) : undefined,
        zoomCenterY: body.zoomCenterY !== undefined ? Number(body.zoomCenterY) : undefined,
        status: validStatuses.includes(body.status as ClipStatus) ? (body.status as ClipStatus) : undefined,
      });

      if (!updated) {
        res.status(404).json({ error: 'Clip not found.' });
        return;
      }
      res.json({ clip: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update clip.';
      res.status(msg === MOCK_TRANSCRIPT_BLOCK_ERROR ? 400 : 500).json({ error: msg });
    }
  });

  app.post('/api/clips/snap-boundary', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        videoId?: unknown;
        campaignId?: unknown;
        startSeconds?: unknown;
        endSeconds?: unknown;
        sourceDuration?: unknown;
      };
      const video = typeof body.videoId === 'string' && body.videoId ? getSourceVideoById(body.videoId) : null;
      const campaignId =
        (typeof body.campaignId === 'string' && body.campaignId.trim()) || video?.campaignId || '';
      const campaign = campaignId ? getCampaignById(campaignId) : null;
      const { maxSeconds: campaignMaxSeconds } = parseCampaignLengthBounds(
        campaign?.rules.map((r) => r.ruleText) ?? []
      );
      const rawBodyDuration = Number(body.sourceDuration);
      const knownSourceDuration =
        Number.isFinite(rawBodyDuration) && rawBodyDuration > 0
          ? rawBodyDuration
          : video?.durationSeconds && video.durationSeconds > 0
            ? video.durationSeconds
            : null;
      const rawStart = Number.isFinite(Number(body.startSeconds)) ? Math.max(0, Number(body.startSeconds)) : 0;
      const rawEnd = Number.isFinite(Number(body.endSeconds))
        ? Math.max(rawStart + 1, Number(body.endSeconds))
        : rawStart + Math.min(30, campaignMaxSeconds);
      const clamped = clampCandidateEditWindow({
        currentStart: rawStart,
        currentEnd: rawEnd,
        patchStart: rawStart,
        patchEnd: rawEnd,
        sourceDuration: knownSourceDuration,
        campaignMaxSeconds,
      });
      const settings = getPublicLocalSettings();
      const resolvedInput = video?.filePath ? path.resolve(video.filePath) : '';
      const hasLocal = Boolean(settings.mediaMode === 'local' && resolvedInput && fs.existsSync(resolvedInput));
      const snapped = await refineClipBoundaries({
        startSeconds: clamped.startSeconds,
        endSeconds: clamped.endSeconds,
        sourceDuration: knownSourceDuration ?? clamped.endSeconds,
        segments: video?.segments,
        maxDurationSeconds: campaignMaxSeconds,
        ffmpegPath: hasLocal ? settings.ffmpegPath : undefined,
        inputPath: hasLocal ? resolvedInput : undefined,
      });
      res.json({ snapped });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to snap boundaries.' });
    }
  });

  app.post('/api/clips/:id/framing-preview', async (req, res) => {
    try {
      const clip = getClipById(req.params.id);
      if (!clip) {
        res.status(404).json({ error: 'Clip not found.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const settings = getPublicLocalSettings();
      const resolvedInput = clip.sourceFilePath ? path.resolve(clip.sourceFilePath) : '';
      const hasLocalFile = Boolean(settings.mediaMode === 'local' && resolvedInput && fs.existsSync(resolvedInput));
      const mediaInfo = hasLocalFile
        ? await inspectLocalMediaFile(settings.ffmpegPath, resolvedInput).catch(() => null)
        : null;

      const validCrops: CropFocus[] = ['left', 'center', 'right'];
      const reqCrop = validCrops.includes(body.cropFocus as CropFocus)
        ? (body.cropFocus as CropFocus)
        : clip.cropFocus;
      const reqCropX =
        body.cropFocusX !== undefined && body.cropFocusX !== null && Number.isFinite(Number(body.cropFocusX))
          ? Number(body.cropFocusX)
          : clip.cropFocusX;
      const reqLayout: VideoLayoutMode =
        body.layoutMode === 'split-screen' || body.layoutMode === 'single' ? body.layoutMode : clip.layoutMode;

      const preview = await renderCroppedFramingPreview({
        ffmpegPath: settings.ffmpegPath,
        inputPath: resolvedInput,
        hasLocalFile,
        startSeconds: body.startSeconds !== undefined ? Number(body.startSeconds) : clip.startSeconds,
        endSeconds: body.endSeconds !== undefined ? Number(body.endSeconds) : clip.endSeconds,
        cropFocus: reqCrop,
        cropFocusX: reqCropX,
        isHdr: Boolean(mediaInfo?.isHdr),
        durationSeconds: mediaInfo?.durationSeconds ?? clip.sourceDuration ?? clip.endSeconds,
        captionStyle: clip.captionStyle,
        captionsEnabled: typeof body.captionsEnabled === 'boolean' ? body.captionsEnabled : clip.captionsEnabled,
        transcriptText: typeof body.transcriptText === 'string' ? body.transcriptText : clip.transcriptText,
        layoutMode: reqLayout,
      });

      res.json({ preview });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to render framing preview.' });
    }
  });

  app.post('/api/clips/:id/silence-preview', async (req, res) => {
    try {
      const clip = getClipById(req.params.id);
      if (!clip) {
        res.status(404).json({ error: 'Clip not found.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const settings = getPublicLocalSettings();
      const resolvedInput = clip.sourceFilePath ? path.resolve(clip.sourceFilePath) : '';
      const hasLocalFile = Boolean(settings.mediaMode === 'local' && resolvedInput && fs.existsSync(resolvedInput));
      const mediaInfo = hasLocalFile
        ? await inspectLocalMediaFile(settings.ffmpegPath, resolvedInput).catch(() => undefined)
        : undefined;

      const preview = await previewSilenceTrim({
        ffmpegPath: settings.ffmpegPath,
        inputPath: resolvedInput,
        hasLocalFile,
        startSeconds: body.startSeconds !== undefined ? Number(body.startSeconds) : clip.startSeconds,
        endSeconds: body.endSeconds !== undefined ? Number(body.endSeconds) : clip.endSeconds,
        transcriptText: typeof body.transcriptText === 'string' ? body.transcriptText : clip.transcriptText,
        mediaInfo,
      });
      res.json({ preview });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to preview silence removals.' });
    }
  });

  app.post('/api/clips/auto-edit-candidate', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const videoId = typeof body.videoId === 'string' ? body.videoId.trim() : '';
      const campaignId = typeof body.campaignId === 'string' ? body.campaignId.trim() : '';
      if (!videoId || !campaignId) {
        res.status(400).json({ error: 'videoId and campaignId are required.' });
        return;
      }
      const rawType = typeof body.videoType === 'string' ? body.videoType.trim().toLowerCase() : '';
      const videoType =
        rawType === 'sports' || rawType === 'talking' || rawType === 'gaming' || rawType === 'other'
          ? rawType
          : undefined;
      const result = await autoEditFromCandidate({
        videoId,
        campaignId,
        startSeconds: Number(body.startSeconds) || 0,
        endSeconds: Number(body.endSeconds) || 30,
        hook: typeof body.hook === 'string' ? body.hook : undefined,
        transcriptText: typeof body.transcriptText === 'string' ? body.transcriptText : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        videoType,
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Auto-Edit failed.' });
    }
  });

  app.post('/api/clips/:id/auto-edit', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await autoEditExistingClip(req.params.id, {
        keepAdvancedEdits: Boolean(body.keepAdvancedEdits),
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Auto-Edit failed.' });
    }
  });

  app.post('/api/clips/:id/suggest-key-moment', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawType = typeof body.videoType === 'string' ? body.videoType.trim().toLowerCase() : '';
      const videoType =
        rawType === 'sports' || rawType === 'talking' || rawType === 'gaming' || rawType === 'other'
          ? rawType
          : undefined;
      const suggestion = await suggestKeyMomentForClip(req.params.id, videoType);
      res.json({ suggestion });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Key moment suggestion failed.' });
    }
  });

  app.put('/api/clips/:id/rules/:ruleId', (req, res) => {
    try {
      const body = (req.body ?? {}) as { checked?: boolean };
      const updated = setClipRuleChecked(req.params.id, req.params.ruleId, Boolean(body.checked));
      if (!updated) {
        res.status(404).json({ error: 'Clip not found.' });
        return;
      }
      res.json({ clip: updated });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update rule checklist.' });
    }
  });

  app.post('/api/clips/:id/export', async (req, res) => {
    try {
      const clip = getClipById(req.params.id);
      if (!clip) {
        res.status(404).json({ error: 'Clip not found.' });
        return;
      }
      if (clip.transcriptIsMock || isClipMockTranscript(clip.id)) {
        res.status(400).json({ error: MOCK_TRANSCRIPT_BLOCK_ERROR });
        return;
      }

      const settings = getPublicLocalSettings();
      const campaignClips = listClips(clip.campaignId);
      const allClips = listClips();
      const baseName = buildExportBaseName(clip, campaignClips, allClips, settings.outputDir);
      const outputFileName = `${baseName}.mp4`;

      const sourceWords = clip.sourceVideoId
        ? (getSourceVideoById(clip.sourceVideoId)?.segments.flatMap((s) => s.words ?? []) ?? [])
        : [];
      const campaign = getCampaignById(clip.campaignId);
      const { mediaProcessor } = getMediaServices();
      const exportRes = await mediaProcessor.exportVerticalClip({
        inputPath: clip.sourceFilePath || clip.sourceFileName,
        outputFileName,
        startSeconds: clip.startSeconds,
        endSeconds: clip.endSeconds,
        captionsEnabled: clip.captionsEnabled,
        captionStyle: clip.captionStyle,
        transcriptText: clip.transcriptText,
        words: sourceWords,
        cropFocus: clip.cropFocus,
        cropFocusX: clip.cropFocusX,
        trimSilence: clip.trimSilence,
        hookText: clip.hookText,
        requiredOverlayText: campaign?.requiredOverlayText || '',
        zoomMode: clip.zoomMode,
        layoutMode: clip.layoutMode,
        overlayAssetPath: clip.overlayAssetPath,
        loudnessNormalize: clip.loudnessNormalize,
        keyMomentStart: clip.keyMomentStart,
        keyMomentEnd: clip.keyMomentEnd,
        keyMomentSlowMo: clip.keyMomentSlowMo,
        keyMomentZoom: clip.keyMomentZoom,
        zoomCenterX: clip.zoomCenterX,
        zoomCenterY: clip.zoomCenterY,
      });

      const updated = markClipExported(
        clip.id,
        exportRes.outputPath,
        exportRes.adapter,
        exportRes.notes
      );

      const firstClipWord = extractWordsFromSegments(
        clip.sourceVideoId ? (getSourceVideoById(clip.sourceVideoId)?.segments ?? []) : []
      ).find((w) => w.end > clip.startSeconds && w.start < clip.endSeconds);
      const rawFirstSpeechOffset = firstClipWord
        ? Math.max(0, firstClipWord.start - clip.startSeconds)
        : null;
      const firstSpeechOffset =
        exportRes.manifest?.firstSpeechOffsetSeconds !== undefined
          ? exportRes.manifest.firstSpeechOffsetSeconds
          : rawFirstSpeechOffset;

      const finalCheck: import('./src/types/clipper.ts').FinalCheckResult =
        exportRes.adapter === 'mock'
          ? {
              checked: false,
              usedVision: false,
              modelUsed: '',
              layer1Passed: false,
              layer1Checks: [],
              layer2Status: 'skipped_preview',
              warnings: [],
              notes: 'Preview mode active: deterministic QA and vision checks run after real local FFmpeg export.',
            }
          : await runPostExportFinalCheck({
              exportedFilePath: exportRes.outputPath,
              hookText: clip.hookText,
              requiredOverlayText: campaign?.requiredOverlayText || '',
              expectedDurationSeconds:
                exportRes.manifest?.plannedDurationSeconds ?? undefined,
              loudnessNormalizeEnabled:
                exportRes.manifest?.loudnessNormalization?.enabled !== undefined
                  ? exportRes.manifest.loudnessNormalization.enabled
                  : clip.loudnessNormalize,
              captionsEnabled: clip.captionsEnabled,
              hasSpeech: clip.transcriptText.trim().length > 0,
              firstSpeechOffsetSeconds: firstSpeechOffset,
              requireAudioStream: Boolean(exportRes.manifest?.encoder?.audioCodec),
            }).catch((checkErr) => ({
              checked: false,
              usedVision: false,
              modelUsed: '',
              layer1Passed: false,
              layer1Checks: [],
              layer2Status: 'error' as const,
              warnings: [],
              notes:
                checkErr instanceof Error
                  ? `Final check skipped (${checkErr.message}). Current clip settings were kept.`
                  : 'Final check skipped. Current clip settings were kept.',
            }));

      const persistManifestWarnings = (
        manifestPath: string,
        manifestObj: ExportManifest,
        warnings: typeof finalCheck.warnings
      ): { manifestSaved: boolean; manifestSaveError?: string } => {
        manifestObj.finalCheckWarnings = warnings;
        const tempManifestUpdate = `${manifestPath}.${process.pid}_${crypto.randomUUID().slice(0, 8)}.tmp`;
        try {
          fs.writeFileSync(tempManifestUpdate, JSON.stringify(manifestObj, null, 2), 'utf8');
          fs.renameSync(tempManifestUpdate, manifestPath);
          return { manifestSaved: true };
        } catch (saveErr) {
          console.error('[whop-clipper] Failed to persist final-check warnings to manifest:', saveErr);
          return {
            manifestSaved: false,
            manifestSaveError:
              saveErr instanceof Error ? saveErr.message : 'Failed to save final-check warnings to manifest.',
          };
        } finally {
          try {
            if (fs.existsSync(tempManifestUpdate)) fs.unlinkSync(tempManifestUpdate);
          } catch {
            // ignore cleanup error
          }
        }
      };

      if (exportRes.manifest && exportRes.manifestPath) {
        const persisted = persistManifestWarnings(
          exportRes.manifestPath,
          exportRes.manifest,
          finalCheck.warnings
        );
        finalCheck.manifestSaved = persisted.manifestSaved;
        if (!persisted.manifestSaved) {
          finalCheck.manifestSaveError = persisted.manifestSaveError;
          finalCheck.notes = `${finalCheck.notes} Failed to save warnings to .export.json (${persisted.manifestSaveError}).`;
        }
      }

      res.json({ clip: updated, exportResult: exportRes, finalCheck });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to export vertical clip.' });
    }
  });

  app.post('/api/clips/:id/final-check', async (req, res) => {
    try {
      const clip = getClipById(req.params.id);
      if (!clip) {
        res.status(404).json({ error: 'Clip not found.' });
        return;
      }
      const campaign = getCampaignById(clip.campaignId);
      const firstClipWord = extractWordsFromSegments(
        clip.sourceVideoId ? (getSourceVideoById(clip.sourceVideoId)?.segments ?? []) : []
      ).find((w) => w.end > clip.startSeconds && w.start < clip.endSeconds);
      const rawFirstSpeechOffset = firstClipWord
        ? Math.max(0, firstClipWord.start - clip.startSeconds)
        : null;

      let manifest: ExportManifest | null = null;
      let manifestPath = '';
      if (clip.outputFilePath && clip.adapterMode === 'local') {
        manifestPath = path.resolve(clip.outputFilePath).replace(/\.mp4$/i, '.export.json');
        if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
          try {
            manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ExportManifest;
          } catch {
            manifest = null;
          }
        }
      }

      const expectedDurationForCheck = manifest
        ? manifest.plannedDurationSeconds
        : clip.trimSilence || clip.keyMomentSlowMo < 1
          ? undefined
          : clip.endSeconds - clip.startSeconds;

      const finalCheck =
        clip.adapterMode === 'mock'
          ? {
              checked: false,
              usedVision: false,
              modelUsed: '',
              layer1Passed: false,
              layer1Checks: [],
              layer2Status: 'skipped_preview' as const,
              warnings: [],
              notes: 'Preview mode clip: deterministic QA runs only on real local FFmpeg exports.',
            }
          : await runPostExportFinalCheck({
              exportedFilePath: clip.outputFilePath,
              hookText: clip.hookText,
              requiredOverlayText: campaign?.requiredOverlayText || '',
              expectedDurationSeconds: expectedDurationForCheck,
              loudnessNormalizeEnabled:
                manifest?.loudnessNormalization?.enabled !== undefined
                  ? manifest.loudnessNormalization.enabled
                  : clip.loudnessNormalize,
              captionsEnabled: clip.captionsEnabled,
              hasSpeech: clip.transcriptText.trim().length > 0,
              firstSpeechOffsetSeconds:
                manifest?.firstSpeechOffsetSeconds !== undefined
                  ? manifest.firstSpeechOffsetSeconds
                  : rawFirstSpeechOffset,
              requireAudioStream: manifest ? Boolean(manifest.encoder?.audioCodec) : undefined,
              forceLocalFiles: clip.adapterMode === 'local',
            });

      if (clip.adapterMode === 'local' && manifest && manifestPath) {
        manifest.finalCheckWarnings = finalCheck.warnings;
        const tempManifestUpdate = `${manifestPath}.${process.pid}_${crypto.randomUUID().slice(0, 8)}.tmp`;
        try {
          fs.writeFileSync(tempManifestUpdate, JSON.stringify(manifest, null, 2), 'utf8');
          fs.renameSync(tempManifestUpdate, manifestPath);
          finalCheck.manifestSaved = true;
        } catch (saveErr) {
          console.error('[whop-clipper] Failed to persist final-check warnings to manifest:', saveErr);
          finalCheck.manifestSaved = false;
          finalCheck.manifestSaveError =
            saveErr instanceof Error ? saveErr.message : 'Failed to update manifest file.';
          finalCheck.notes = `${finalCheck.notes} Failed to save warnings to .export.json (${finalCheck.manifestSaveError}).`;
        } finally {
          try {
            if (fs.existsSync(tempManifestUpdate)) fs.unlinkSync(tempManifestUpdate);
          } catch {
            // ignore cleanup error
          }
        }
      } else if (clip.adapterMode === 'local' && manifestPath && !manifest) {
        finalCheck.manifestSaved = false;
        finalCheck.manifestSaveError = 'Export manifest file could not be read or written.';
      }

      res.json({ finalCheck });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to run final AI check.',
      });
    }
  });

  app.post('/api/clips/posting-pack', (req, res) => {
    try {
      const body = (req.body ?? {}) as { clipIds?: unknown };
      const ids = Array.isArray(body.clipIds)
        ? body.clipIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 30)
        : [];
      if (ids.length === 0) {
        res.status(400).json({ error: 'Select at least one clip to build a posting pack.' });
        return;
      }
      const clips = ids.map((id) => getClipById(id)).filter((c): c is Clip => Boolean(c));
      if (clips.length === 0) {
        res.status(404).json({ error: 'No matching clips found.' });
        return;
      }
      const campaign = clips[0]?.campaignId ? getCampaignById(clips[0].campaignId) : null;
      const postingPack = buildPostingPackForClips(clips, campaign);
      res.json({ postingPack });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to build posting pack.';
      res.status(msg.toLowerCase().includes('mock') ? 400 : 500).json({ error: msg });
    }
  });

  app.delete('/api/clips/:id', (req, res) => {
    try {
      const ok = deleteClip(req.params.id);
      if (!ok) {
        res.status(404).json({ error: 'Clip not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete clip.' });
    }
  });

  // -------------------------------------------------------------------------
  // Stage 3: Publishing Queue (Review Gate + Manual Posting)
  // -------------------------------------------------------------------------

  app.get('/api/publish-queue', (_req, res) => {
    try {
      res.json({ items: listPublishQueueItems() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load publish queue.' });
    }
  });

  app.post('/api/publish-queue', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const item = createPublishQueueItem({
        clipId: typeof body.clipId === 'string' ? body.clipId : '',
        title: typeof body.title === 'string' ? body.title : '',
        caption: typeof body.caption === 'string' ? body.caption : '',
        hashtags: typeof body.hashtags === 'string' ? body.hashtags : '',
        platform: body.platform as Platform,
        plannedDate: typeof body.plannedDate === 'string' ? body.plannedDate : '',
      });
      res.status(201).json({ item });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to queue clip.' });
    }
  });

  app.put('/api/publish-queue/:id', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const updated = updatePublishQueueItem(req.params.id, {
        title: typeof body.title === 'string' ? body.title : undefined,
        caption: typeof body.caption === 'string' ? body.caption : undefined,
        hashtags: typeof body.hashtags === 'string' ? body.hashtags : undefined,
        platform: typeof body.platform === 'string' ? (body.platform as Platform) : undefined,
        plannedDate: typeof body.plannedDate === 'string' ? body.plannedDate : undefined,
      });
      if (!updated) {
        res.status(404).json({ error: 'Queue item not found.' });
        return;
      }
      res.json({ item: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update queue item.' });
    }
  });

  app.post('/api/publish-queue/:id/approve', (req, res) => {
    try {
      const body = (req.body ?? {}) as { approved?: boolean };
      const updated = setPublishQueueApproval(req.params.id, body.approved !== false);
      if (!updated) {
        res.status(404).json({ error: 'Queue item not found.' });
        return;
      }
      res.json({ item: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update approval.' });
    }
  });

  app.post('/api/publish-queue/:id/mark-posted', (req, res) => {
    try {
      const body = (req.body ?? {}) as { postUrl?: string };
      const updated = markPublishQueueItemPosted(req.params.id, typeof body.postUrl === 'string' ? body.postUrl : '');
      if (!updated) {
        res.status(404).json({ error: 'Queue item not found.' });
        return;
      }
      res.json({ item: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to record post link.' });
    }
  });

  app.get('/api/publish-queue/:id/artifacts', (req, res) => {
    try {
      const item = getPublishQueueItemById(req.params.id);
      if (!item) {
        res.status(404).json({ error: 'Queue item not found.' });
        return;
      }

      const settings = getPublicLocalSettings();
      const { mp4Path, srtPath, manifestPath } = resolvePublishQueueArtifactPaths(item, settings.outputDir);
      const mp4Exists = Boolean(item.outputFilePath) && fs.existsSync(mp4Path);
      const srtExists = Boolean(item.outputFilePath) && fs.existsSync(srtPath);
      const manifestExists = Boolean(item.outputFilePath) && fs.existsSync(manifestPath);

      let srtPreview: string | null = null;
      if (srtExists) {
        try {
          srtPreview = fs.readFileSync(srtPath, 'utf8').slice(0, 4000);
        } catch {
          srtPreview = null;
        }
      }

      let manifest: ExportManifest | null = null;
      if (manifestExists) {
        try {
          manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ExportManifest;
        } catch {
          manifest = null;
        }
      }

      const payload: PublishQueueArtifactsResult = {
        adapterMode: settings.mediaMode,
        mp4Path,
        srtPath,
        manifestPath,
        mp4Exists,
        srtExists,
        manifestExists,
        srtPreview,
        manifest,
      };
      res.json(payload);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to inspect clip artifacts.' });
    }
  });

  app.post('/api/publish-queue/:id/open-folder', async (req, res) => {
    try {
      const item = getPublishQueueItemById(req.params.id);
      if (!item) {
        res.status(404).json({ error: 'Queue item not found.' });
        return;
      }

      const body = (req.body ?? {}) as { target?: unknown };
      const target =
        body.target === 'mp4' ||
        body.target === 'srt' ||
        body.target === 'manifest' ||
        body.target === 'folder'
          ? body.target
          : 'mp4';

      const settings = getPublicLocalSettings();
      const { folderPath, mp4Path, srtPath, manifestPath } = resolvePublishQueueArtifactPaths(
        item,
        settings.outputDir
      );
      const targetFile =
        target === 'srt' ? srtPath : target === 'manifest' ? manifestPath : mp4Path;

      if (settings.mediaMode === 'local') {
        const resolvedFolder = path.resolve(folderPath);
        const resolvedTarget = path.resolve(targetFile);
        if (!fs.existsSync(resolvedFolder)) {
          fs.mkdirSync(resolvedFolder, { recursive: true });
        }

        try {
          if (process.platform === 'win32') {
            if (target !== 'folder' && item.outputFilePath && fs.existsSync(resolvedTarget)) {
              await execFileAsync('explorer.exe', ['/select,', resolvedTarget]);
            } else {
              await execFileAsync('explorer.exe', [resolvedFolder]);
            }
          } else if (process.platform === 'darwin') {
            if (target !== 'folder' && item.outputFilePath && fs.existsSync(resolvedTarget)) {
              await execFileAsync('open', ['-R', resolvedTarget]);
            } else {
              await execFileAsync('open', [resolvedFolder]);
            }
          } else {
            if ((target === 'srt' || target === 'manifest') && item.outputFilePath && fs.existsSync(resolvedTarget)) {
              await execFileAsync('xdg-open', [resolvedTarget]);
            } else {
              await execFileAsync('xdg-open', [resolvedFolder]);
            }
          }
        } catch {
          // explorer.exe on Windows often returns exit code 1 even after opening the folder
        }

        res.json({
          adapter: 'local',
          opened: true,
          folderPath: resolvedFolder,
          filePath: resolvedTarget,
          notes:
            target === 'srt'
              ? 'Opened subtitle sidecar (.srt) location locally.'
              : target === 'manifest'
                ? 'Opened export manifest (.export.json) location locally.'
                : 'Opened clip folder locally.',
        });
        return;
      }

      res.json({
        adapter: 'mock',
        opened: false,
        folderPath,
        filePath: targetFile,
        notes: 'Preview sandbox cannot open Windows File Explorer. Run locally on Windows to launch Explorer directly, or copy the folder path.',
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to resolve folder path.' });
    }
  });

  app.delete('/api/publish-queue/:id', (req, res) => {
    try {
      const ok = deletePublishQueueItem(req.params.id);
      if (!ok) {
        res.status(404).json({ error: 'Queue item not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete queue item.' });
    }
  });

  // -------------------------------------------------------------------------
  // Stage 4: Earnings Tracking & CSV Export
  // -------------------------------------------------------------------------

  function parseEarningsFilters(query: Record<string, unknown>) {
    const campaignId = typeof query.campaignId === 'string' ? query.campaignId.trim() : undefined;
    const rawPlatform = typeof query.platform === 'string' ? query.platform.trim() : undefined;
    const platform: Platform | 'All' | undefined =
      rawPlatform === 'All' || (rawPlatform && ALL_PLATFORMS.includes(rawPlatform as Platform))
        ? (rawPlatform as Platform | 'All')
        : undefined;
    const rawStatus = typeof query.status === 'string' ? query.status.trim() : undefined;
    const status: SubmissionStatus | 'all' | undefined =
      rawStatus === 'all' ||
      rawStatus === 'pending' ||
      rawStatus === 'approved' ||
      rawStatus === 'rejected'
        ? rawStatus
        : undefined;
    const rawMonth = typeof query.month === 'string' ? query.month.trim() : undefined;
    const month =
      rawMonth === 'all' || (rawMonth && /^\d{4}-\d{2}$/.test(rawMonth)) ? rawMonth : undefined;

    return { campaignId, platform, status, month };
  }

  app.get('/api/earnings', (req, res) => {
    try {
      const filters = parseEarningsFilters(req.query as Record<string, unknown>);
      res.json(getEarningsLedger(filters));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load earnings ledger.' });
    }
  });

  app.get('/api/earnings/export.csv', (req, res) => {
    try {
      const filters = parseEarningsFilters(req.query as Record<string, unknown>);
      const ledger = getEarningsLedger(filters);
      const csv = buildEarningsCsv(ledger.submissions);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="whop-clipper-earnings.csv"');
      res.send(csv);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to export earnings CSV.' });
    }
  });

  app.post('/api/earnings', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const submission = createSubmission({
        campaignId: typeof body.campaignId === 'string' ? body.campaignId : '',
        postTitle: typeof body.postTitle === 'string' ? body.postTitle : '',
        postUrl: typeof body.postUrl === 'string' ? body.postUrl : '',
        platform: body.platform as Platform,
        postedDate: typeof body.postedDate === 'string' ? body.postedDate : '',
        views: Number(body.views ?? 0),
        status: body.status as SubmissionStatus,
        payout: Number(body.payout ?? 0),
        notes: typeof body.notes === 'string' ? body.notes : '',
      });
      res.status(201).json({ submission });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create submission.' });
    }
  });

  app.put('/api/earnings/:id', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const updated = updateSubmission(req.params.id, {
        campaignId: typeof body.campaignId === 'string' ? body.campaignId : undefined,
        postTitle: typeof body.postTitle === 'string' ? body.postTitle : undefined,
        postUrl: typeof body.postUrl === 'string' ? body.postUrl : undefined,
        platform: typeof body.platform === 'string' ? (body.platform as Platform) : undefined,
        postedDate: typeof body.postedDate === 'string' ? body.postedDate : undefined,
        views: body.views !== undefined ? Number(body.views) : undefined,
        status: typeof body.status === 'string' ? (body.status as SubmissionStatus) : undefined,
        payout: body.payout !== undefined ? Number(body.payout) : undefined,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
      });
      if (!updated) {
        res.status(404).json({ error: 'Submission not found.' });
        return;
      }
      res.json({ submission: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update submission.' });
    }
  });

  app.delete('/api/earnings/:id', (req, res) => {
    try {
      const ok = deleteSubmission(req.params.id);
      if (!ok) {
        res.status(404).json({ error: 'Submission not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete submission.' });
    }
  });

  // -------------------------------------------------------------------------
  // Local Settings & Adapter Test
  // -------------------------------------------------------------------------

  app.get('/api/settings', (_req, res) => {
    try {
      res.json({ settings: getPublicLocalSettings() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to read local settings.' });
    }
  });

  app.put('/api/settings', (req, res) => {
    try {
      const body = (req.body ?? {}) as LocalSettingsUpdate;
      res.json({ settings: updateLocalSettings(body) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save local settings.' });
    }
  });

  app.post('/api/media/test-adapters', async (_req, res) => {
    try {
      const settings = getPublicLocalSettings();
      const { mediaProcessor, transcriber } = getMediaServices();
      const probe = await mediaProcessor.probeVideo('sample_vod_recording.mp4');
      const transcription = await transcriber.transcribeAndSuggestSegments({
        audioOrVideoPath: 'sample_vod_recording.mp4',
        model: settings.whisperModel,
        preferredDevice: settings.whisperDevice,
      });
      res.json({ probe, transcription });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Media adapter test failed.' });
    }
  });

  // -------------------------------------------------------------------------
  // Integrations: Whop API Sync / URL Prefill & Local Workspace Backup
  // -------------------------------------------------------------------------

  app.post('/api/integrations/whop/inspect-url', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { url?: unknown };
      const url = typeof body.url === 'string' ? body.url : '';
      const result = await inspectWhopCampaignUrl(url);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to inspect Whop URL.' });
    }
  });

  app.post('/api/integrations/campaign/parse-brief', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { text?: unknown; fileName?: unknown; base64Pdf?: unknown };
      const result = await parseCampaignBrief({
        text: typeof body.text === 'string' ? body.text : undefined,
        fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
        base64Pdf: typeof body.base64Pdf === 'string' ? body.base64Pdf : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to parse campaign brief.' });
    }
  });

  app.post('/api/integrations/whop/sync', async (_req, res) => {
    try {
      const result = await syncWhopApiCampaigns();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Whop API sync failed.' });
    }
  });

  app.get('/api/ai/ollama/status', async (req, res) => {
    try {
      const overrideUrl = typeof req.query.url === 'string' ? req.query.url.trim() : undefined;
      const status = await checkOllamaStatus(overrideUrl);
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid Ollama URL.' });
    }
  });

  app.post('/api/ai/ollama/draft', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawPlatform = typeof body.platform === 'string' ? body.platform : undefined;
      const platform =
        rawPlatform && ALL_PLATFORMS.includes(rawPlatform as Platform)
          ? (rawPlatform as Platform)
          : undefined;
      const campaignRules = Array.isArray(body.campaignRules)
        ? body.campaignRules.filter((r): r is string => typeof r === 'string')
        : undefined;

      const draft = await generateClipHooksAndCaption({
        transcript: typeof body.transcript === 'string' ? body.transcript : '',
        clipTitle: typeof body.clipTitle === 'string' ? body.clipTitle : undefined,
        campaignName: typeof body.campaignName === 'string' ? body.campaignName : undefined,
        campaignRules,
        platform,
        model: typeof body.model === 'string' ? body.model : undefined,
      });
      res.json(draft);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to draft with local Ollama AI.' });
    }
  });

  app.post('/api/ai/assistant/chat', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const message = typeof body.message === 'string' ? body.message : '';
      if (!message.trim()) {
        res.status(400).json({ error: 'Enter a question or instruction for the Whop Clipper Assistant.' });
        return;
      }

      const rawSection = typeof body.activeSection === 'string' ? body.activeSection : 'campaigns';
      const activeSection: AssistantSectionTarget =
        rawSection === 'clip-studio' ||
        rawSection === 'publish-queue' ||
        rawSection === 'earnings'
          ? rawSection
          : 'campaigns';

      const history = Array.isArray(body.history)
        ? body.history.filter(
            (m): m is AssistantChatMessage =>
              Boolean(m) &&
              typeof m === 'object' &&
              ((m as AssistantChatMessage).role === 'user' || (m as AssistantChatMessage).role === 'assistant') &&
              typeof (m as AssistantChatMessage).content === 'string'
          )
        : [];

      const result = await runScopedAppAssistant({
        message,
        history,
        activeSection,
        selectedCampaignId: typeof body.selectedCampaignId === 'string' ? body.selectedCampaignId : null,
      });

      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to run Whop Clipper Assistant.',
      });
    }
  });

  app.get('/api/mcp/info', (_req, res) => {
    try {
      res.json(getMcpConnectionInfo());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to inspect MCP server path.' });
    }
  });

  app.post('/api/mcp/install', (req, res) => {
    try {
      const body = (req.body ?? {}) as { target?: unknown };
      if (body.target !== 'claude-desktop' && body.target !== 'cursor') {
        res.status(400).json({ error: 'Invalid MCP client target. Choose claude-desktop or cursor.' });
        return;
      }
      const result = installMcpClientConfig(body.target as McpInstallTarget);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to install MCP config.' });
    }
  });

  app.get('/api/backup/export', (_req, res) => {
    try {
      const backup = exportWorkspaceBackup();
      const dateStr = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="whop-clipper-backup-${dateStr}.json"`);
      res.send(JSON.stringify(backup, null, 2));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to export workspace backup.' });
    }
  });

  app.post('/api/backup/restore', (req, res) => {
    try {
      const restored = restoreWorkspaceBackup(req.body);
      res.json({ ok: true, restored });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to restore workspace backup.' });
    }
  });

  app.get('/api/app/check-updates', async (_req, res) => {
    const currentVersion = '1.0.0';
    const releasesPageUrl = 'https://github.com/Dice-e/Whop_Clipper/releases';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7000);

    try {
      const ghRes = await fetch('https://api.github.com/repos/Dice-e/Whop_Clipper/releases?per_page=3', {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'WhopClipperDesktop/1.0',
        },
        signal: controller.signal,
      });

      if (ghRes.status === 404 || ghRes.status === 401 || ghRes.status === 403) {
        res.json({
          currentVersion,
          latestTag: '',
          releaseName: '',
          publishedAt: '',
          assetName: '',
          downloadUrl: releasesPageUrl,
          releasesPageUrl,
          updateAvailable: false,
          isPrivateOrUnavailable: true,
          notes:
            'Your GitHub repository is private or has no public release yet. Sign in to GitHub and open Releases to download the latest .exe.',
        });
        return;
      }

      if (!ghRes.ok) {
        res.json({
          currentVersion,
          latestTag: '',
          releaseName: '',
          publishedAt: '',
          assetName: '',
          downloadUrl: releasesPageUrl,
          releasesPageUrl,
          updateAvailable: false,
          isPrivateOrUnavailable: true,
          notes: `Could not query GitHub Releases (HTTP ${ghRes.status}). Open GitHub Releases directly to check builds.`,
        });
        return;
      }

      const releases = (await ghRes.json().catch(() => [])) as Array<{
        tag_name?: string;
        name?: string;
        published_at?: string;
        html_url?: string;
        assets?: Array<{ name?: string; browser_download_url?: string }>;
      }>;

      const newest = Array.isArray(releases) ? releases[0] : undefined;
      if (!newest) {
        res.json({
          currentVersion,
          latestTag: '',
          releaseName: '',
          publishedAt: '',
          assetName: '',
          downloadUrl: releasesPageUrl,
          releasesPageUrl,
          updateAvailable: false,
          isPrivateOrUnavailable: false,
          notes: 'No GitHub Releases published yet. Push to main or run the Windows build workflow to publish one.',
        });
        return;
      }

      const exeAsset = newest.assets?.find((a) => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.exe'));
      const latestTag = String(newest.tag_name || 'latest');
      const normalizedRemote = latestTag.replace(/^v/i, '');
      const semverMatch = /^\d+\.\d+\.\d+$/.test(normalizedRemote);
      const updateAvailable = semverMatch ? normalizedRemote !== currentVersion : false;

      const rawAssetUrl = exeAsset?.browser_download_url || newest.html_url || releasesPageUrl;
      const safeDownloadUrl =
        /^https:\/\/(github\.com|objects\.githubusercontent\.com)\//i.test(rawAssetUrl)
          ? rawAssetUrl
          : releasesPageUrl;

      res.json({
        currentVersion,
        latestTag,
        releaseName: String(newest.name || latestTag),
        publishedAt: String(newest.published_at || ''),
        assetName: String(exeAsset?.name || ''),
        downloadUrl: safeDownloadUrl,
        releasesPageUrl,
        updateAvailable,
        isPrivateOrUnavailable: false,
        notes: updateAvailable
          ? `New version ${latestTag} is available on GitHub Releases.`
          : `Latest GitHub Release is "${newest.name || latestTag}" (current app version: v${currentVersion}).`,
      });
    } catch (err) {
      res.json({
        currentVersion,
        latestTag: '',
        releaseName: '',
        publishedAt: '',
        assetName: '',
        downloadUrl: releasesPageUrl,
        releasesPageUrl,
        updateAvailable: false,
        isPrivateOrUnavailable: true,
        notes:
          err instanceof Error
            ? `Update check could not reach GitHub (${err.message}).`
            : 'Update check could not reach GitHub.',
      });
    } finally {
      clearTimeout(timeout);
    }
  });

  return app;
}

export interface StartServerOptions {
  port?: number;
  host?: string;
  distDir?: string;
  mode?: 'dev' | 'production';
}

export interface StartedServer {
  port: number;
  close: () => Promise<void>;
}

export async function startServer(options: StartServerOptions = {}): Promise<StartedServer> {
  const requestedPort = options.port ?? Number(process.env.PORT || 3000);
  // Private by default. Hosted previews (AI Studio / Cloud Run) must listen on all interfaces.
  const isHostedPreview = Boolean(process.env.K_SERVICE) || /^https?:\/\//.test(process.env.APP_URL || '');
  const host = options.host ?? (process.env.HOST?.trim() || (isHostedPreview ? '0.0.0.0' : '127.0.0.1'));
  const app = createApp({ localOnly: ['127.0.0.1', 'localhost', '::1'].includes(host) });
  const isProd = options.mode ? options.mode === 'production' : process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(
      options.distDir || process.env.WHOP_CLIPPER_DIST_DIR || path.resolve(process.cwd(), 'dist')
    );
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  return new Promise<StartedServer>((resolve, reject) => {
    const server = app.listen(requestedPort, host, () => {
      const addr = server.address() as AddressInfo | null;
      const actualPort = addr?.port ?? requestedPort;
      console.log(`Whop Clipper server listening on http://${host}:${actualPort}`);
      resolve({
        port: actualPort,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => {
              if (err) rejClose(err);
              else resClose();
            });
          }),
      });
    });
    server.on('error', reject);
  });
}

if (process.env.WHOP_CLIPPER_EMBEDDED !== '1' && !process.versions.electron) {
  startServer().catch((err) => {
    console.error('Failed to start Whop Clipper server:', err);
    process.exit(1);
  });
}
