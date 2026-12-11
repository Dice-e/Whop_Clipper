import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import {
  createCampaign,
  createClip,
  createSourceVideo,
  deleteCampaign,
  deleteClip,
  deleteSourceVideo,
  getCampaignById,
  getClipById,
  getDashboardSummary,
  getDb,
  getSourceVideoById,
  listCampaigns,
  listClips,
  listSourceVideos,
  markClipExported,
  saveSourceVideoTranscript,
  setClipRuleChecked,
  updateCampaign,
  updateClip,
  validateCampaignInput,
} from './server/db.ts';
import { getMediaServices } from './server/media/index.ts';
import { getPublicLocalSettings, updateLocalSettings } from './server/settings.ts';
import type {
  CaptionStyle,
  ClipStatus,
  LocalSettingsUpdate,
} from './src/types/clipper.ts';

dotenv.config();

export function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Initialize local SQLite database
  getDb();

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, stage: 2 });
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
      const validation = validateCampaignInput(req.body);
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
        durationSeconds: probe.durationSeconds,
        width: probe.width,
        height: probe.height,
        fps: probe.fps,
        adapterMode: probe.adapter,
      });

      res.status(201).json({ video, probe });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to import video.' });
    }
  });

  app.post('/api/videos/:id/transcribe', async (req, res) => {
    try {
      const video = getSourceVideoById(req.params.id);
      if (!video) {
        res.status(404).json({ error: 'Imported video not found.' });
        return;
      }

      const settings = getPublicLocalSettings();
      const { transcriber } = getMediaServices();
      const result = await transcriber.transcribeAndSuggestSegments({
        audioOrVideoPath: video.filePath || video.fileName,
        model: settings.whisperModel,
        preferredDevice: settings.whisperDevice,
        durationHintSeconds: video.durationSeconds,
      });

      const updated = saveSourceVideoTranscript(
        video.id,
        result.segments,
        result.deviceUsed,
        result.adapter
      );

      res.json({ video: updated, transcription: result });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Transcription failed.' });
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

      const validStyles: CaptionStyle[] = ['bold-bottom', 'center-highlight', 'minimal-clean'];
      const captionStyle = validStyles.includes(body.captionStyle as CaptionStyle)
        ? (body.captionStyle as CaptionStyle)
        : 'bold-bottom';

      const clip = createClip({
        campaignId,
        sourceVideoId: typeof body.sourceVideoId === 'string' ? body.sourceVideoId : null,
        title,
        sourceFileName: typeof body.sourceFileName === 'string' ? body.sourceFileName : '',
        sourceFilePath: typeof body.sourceFilePath === 'string' ? body.sourceFilePath : '',
        sourceDuration: Number(body.sourceDuration) || 0,
        startSeconds: Number(body.startSeconds) || 0,
        endSeconds: Number(body.endSeconds) || 30,
        transcriptText: typeof body.transcriptText === 'string' ? body.transcriptText : '',
        captionStyle,
        captionsEnabled: body.captionsEnabled !== false,
      });

      res.status(201).json({ clip });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create clip.' });
    }
  });

  app.put('/api/clips/:id', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const validStyles: CaptionStyle[] = ['bold-bottom', 'center-highlight', 'minimal-clean'];
      const validStatuses: ClipStatus[] = ['in_progress', 'ready', 'posted'];

      const updated = updateClip(req.params.id, {
        title: typeof body.title === 'string' ? body.title : undefined,
        startSeconds: body.startSeconds !== undefined ? Number(body.startSeconds) : undefined,
        endSeconds: body.endSeconds !== undefined ? Number(body.endSeconds) : undefined,
        transcriptText: typeof body.transcriptText === 'string' ? body.transcriptText : undefined,
        captionStyle: validStyles.includes(body.captionStyle as CaptionStyle)
          ? (body.captionStyle as CaptionStyle)
          : undefined,
        captionsEnabled: typeof body.captionsEnabled === 'boolean' ? body.captionsEnabled : undefined,
        status: validStatuses.includes(body.status as ClipStatus) ? (body.status as ClipStatus) : undefined,
      });

      if (!updated) {
        res.status(404).json({ error: 'Clip not found.' });
        return;
      }
      res.json({ clip: updated });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update clip.' });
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

      const safeTitle = clip.title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'clip';
      const outputFileName = `${safeTitle}_${clip.id.slice(-6)}_9x16.mp4`;

      const { mediaProcessor } = getMediaServices();
      const exportRes = await mediaProcessor.exportVerticalClip({
        inputPath: clip.sourceFilePath || clip.sourceFileName,
        outputFileName,
        startSeconds: clip.startSeconds,
        endSeconds: clip.endSeconds,
        captionsEnabled: clip.captionsEnabled,
        captionStyle: clip.captionStyle,
        transcriptText: clip.transcriptText,
      });

      const updated = markClipExported(
        clip.id,
        exportRes.outputPath,
        exportRes.adapter,
        exportRes.notes
      );

      res.json({ clip: updated, exportResult: exportRes });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to export vertical clip.' });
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
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save local settings.' });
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

  return app;
}

async function startServer() {
  const app = createApp();
  const port = Number(process.env.PORT || 3000);
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Whop Clipper server listening on http://localhost:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Whop Clipper server:', err);
  process.exit(1);
});
