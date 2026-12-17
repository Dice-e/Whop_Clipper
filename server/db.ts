import crypto from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  Campaign,
  CampaignInput,
  CampaignMaterial,
  CampaignMaterialType,
  CampaignRule,
  CampaignStatus,
  CaptionStyle,
  Clip,
  ClipCreateInput,
  ClipRuleChecklistItem,
  ClipStatus,
  ClipUpdateInput,
  CropFocus,
  DashboardSummary,
  EarningsBreakdownRow,
  EarningsLedgerResponse,
  EarningsSubmission,
  EarningsSubmissionCreateInput,
  EarningsSubmissionUpdateInput,
  KeyMomentSlowMo,
  Platform,
  PublishQueueCreateInput,
  PublishQueueItem,
  PublishQueueUpdateInput,
  PublishReviewStatus,
  SourceVideo,
  SubmissionStatus,
  TranscriptCorrectionEntry,
  TranscriptSegmentSuggestion,
  VideoLayoutMode,
  VideoZoomMode,
  WorkspaceBackupData,
} from '../src/types/clipper.ts';
import { ALL_PLATFORMS } from '../src/types/clipper.ts';
import { clampCandidateEditWindow, parseCampaignLengthBounds } from '../src/shared/clipRules.ts';
import { getDbPath } from './paths.ts';

export const MOCK_TRANSCRIPT_BLOCK_ERROR =
  'Mock transcripts are preview-only and cannot be approved, exported, or queued for publishing. Switch to Local faster-whisper and transcribe real audio first.';

let dbInstance: DatabaseSync | null = null;

export function closeDb(): void {
  if (dbInstance) {
    try {
      dbInstance.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore checkpoint error on shutdown
    }
    try {
      dbInstance.close();
    } catch {
      // ignore if already closed
    }
    dbInstance = null;
  }
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((c) => c.name === column);
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function toPositiveOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
}

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;

  const db = new DatabaseSync(getDbPath());
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS campaigns (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      link TEXT NOT NULL,
      pay_per_1k_views REAL NOT NULL,
      budget REAL NOT NULL,
      allowed_platforms TEXT NOT NULL,
      deadline TEXT NOT NULL,
      source_footage_link TEXT NOT NULL DEFAULT '',
      required_overlay_text TEXT NOT NULL DEFAULT '',
      terms_jargon TEXT NOT NULL DEFAULT '',
      corrections_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS campaign_rules (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      rule_text TEXT NOT NULL,
      is_required INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS campaign_materials (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL DEFAULT '',
      material_type TEXT NOT NULL CHECK (material_type IN ('brief', 'video', 'asset')),
      file_size INTEGER NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS source_videos (
      id TEXT PRIMARY KEY,
      campaign_id TEXT,
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL DEFAULT '',
      duration_seconds REAL,
      width INTEGER,
      height INTEGER,
      fps REAL,
      transcript_json TEXT NOT NULL DEFAULT '[]',
      transcribed_device TEXT NOT NULL DEFAULT '',
      transcript_is_mock INTEGER NOT NULL DEFAULT 0,
      terms_jargon TEXT NOT NULL DEFAULT '',
      adapter_mode TEXT NOT NULL DEFAULT 'mock',
      created_at TEXT NOT NULL,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS clips (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      source_video_id TEXT,
      title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('in_progress', 'ready', 'posted')),
      source_file_name TEXT NOT NULL DEFAULT '',
      source_file_path TEXT NOT NULL DEFAULT '',
      source_duration REAL,
      start_seconds REAL NOT NULL DEFAULT 0,
      end_seconds REAL NOT NULL DEFAULT 30,
      transcript_text TEXT NOT NULL DEFAULT '',
      caption_style TEXT NOT NULL DEFAULT 'bold-bottom',
      captions_enabled INTEGER NOT NULL DEFAULT 1,
      crop_focus TEXT NOT NULL DEFAULT 'center',
      crop_focus_x REAL NOT NULL DEFAULT 0.5,
      crop_focus_version INTEGER NOT NULL DEFAULT 0,
      trim_silence INTEGER NOT NULL DEFAULT 0,
      hook_text TEXT NOT NULL DEFAULT '',
      post_caption TEXT NOT NULL DEFAULT '',
      zoom_mode TEXT NOT NULL DEFAULT 'none',
      layout_mode TEXT NOT NULL DEFAULT 'single',
      overlay_asset_path TEXT NOT NULL DEFAULT '',
      key_moment_start REAL,
      key_moment_end REAL,
      key_moment_slow_mo REAL NOT NULL DEFAULT 1,
      key_moment_zoom INTEGER NOT NULL DEFAULT 0,
      zoom_center_x REAL NOT NULL DEFAULT 0.5,
      zoom_center_y REAL NOT NULL DEFAULT 0.5,
      loudness_normalize INTEGER NOT NULL DEFAULT 1,
      transcript_is_mock INTEGER NOT NULL DEFAULT 0,
      output_file_path TEXT NOT NULL DEFAULT '',
      adapter_mode TEXT NOT NULL DEFAULT 'mock',
      export_notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
      FOREIGN KEY (source_video_id) REFERENCES source_videos(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS clip_rule_checks (
      clip_id TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      checked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (clip_id, rule_id),
      FOREIGN KEY (clip_id) REFERENCES clips(id) ON DELETE CASCADE,
      FOREIGN KEY (rule_id) REFERENCES campaign_rules(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS publish_queue_items (
      id TEXT PRIMARY KEY,
      clip_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      title TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      hashtags TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL,
      planned_date TEXT NOT NULL,
      review_status TEXT NOT NULL CHECK (review_status IN ('pending_review', 'approved', 'posted')),
      post_url TEXT NOT NULL DEFAULT '',
      approved_at TEXT NOT NULL DEFAULT '',
      posted_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (clip_id) REFERENCES clips(id) ON DELETE CASCADE,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      queue_item_id TEXT,
      post_title TEXT NOT NULL DEFAULT '',
      post_url TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL,
      posted_date TEXT NOT NULL DEFAULT '',
      views INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
      payout REAL NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
      FOREIGN KEY (queue_item_id) REFERENCES publish_queue_items(id) ON DELETE CASCADE
    );
  `);

  // Capture column presence BEFORE ensureColumn so migrations know which historical schema shape is upgrading.
  const hadCropFocusXColumn = hasColumn(db, 'clips', 'crop_focus_x');
  const hadCropFocusVersionColumn = hasColumn(db, 'clips', 'crop_focus_version');

  // Idempotent column migrations for existing Stage 1/2/3 databases
  ensureColumn(db, 'clips', 'source_video_id', 'TEXT');
  ensureColumn(db, 'clips', 'source_file_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'source_file_path', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'source_duration', 'REAL');
  ensureColumn(db, 'clips', 'start_seconds', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'clips', 'end_seconds', 'REAL NOT NULL DEFAULT 30');
  ensureColumn(db, 'clips', 'transcript_text', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'caption_style', "TEXT NOT NULL DEFAULT 'bold-bottom'");
  ensureColumn(db, 'clips', 'captions_enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'clips', 'crop_focus', "TEXT NOT NULL DEFAULT 'center'");
  ensureColumn(db, 'clips', 'trim_silence', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'clips', 'hook_text', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'post_caption', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'zoom_mode', "TEXT NOT NULL DEFAULT 'none'");
  ensureColumn(db, 'clips', 'layout_mode', "TEXT NOT NULL DEFAULT 'single'");
  ensureColumn(db, 'clips', 'overlay_asset_path', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'key_moment_start', 'REAL');
  ensureColumn(db, 'clips', 'key_moment_end', 'REAL');
  ensureColumn(db, 'clips', 'key_moment_slow_mo', 'REAL NOT NULL DEFAULT 1');
  ensureColumn(db, 'clips', 'key_moment_zoom', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'clips', 'zoom_center_x', 'REAL NOT NULL DEFAULT 0.5');
  ensureColumn(db, 'clips', 'zoom_center_y', 'REAL NOT NULL DEFAULT 0.5');
  ensureColumn(db, 'clips', 'loudness_normalize', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'clips', 'output_file_path', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'adapter_mode', "TEXT NOT NULL DEFAULT 'mock'");
  ensureColumn(db, 'clips', 'export_notes', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'updated_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'submissions', 'queue_item_id', 'TEXT');
  ensureColumn(db, 'submissions', 'post_title', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'submissions', 'post_url', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'submissions', 'posted_date', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'submissions', 'notes', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'submissions', 'updated_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'campaigns', 'source_footage_link', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'campaigns', 'required_overlay_text', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'campaigns', 'terms_jargon', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'campaigns', 'corrections_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'source_videos', 'terms_jargon', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'source_videos', 'transcript_is_mock', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'clips', 'transcript_is_mock', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'clips', 'crop_focus_x', 'REAL NOT NULL DEFAULT 0.5');
  ensureColumn(db, 'clips', 'crop_focus_version', 'INTEGER NOT NULL DEFAULT 0');

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  /**
   * Crop framing upgrade rule (one-time, guarded by schema_migrations + crop_focus_version + pre-column check):
   * - Truly pre-crop_focus_x databases (!hadCropFocusXColumn) never ran slider-aware code;
   *   their left/right rows received SQLite DEFAULT 0.5 on column add, so backfill left->0.0 and right->1.0
   *   only on rows with crop_focus_version = 0.
   * - Databases upgrading from the previous every-startup-backfill or slider-aware schemas
   *   already had the crop_focus_x column (hadCropFocusXColumn = true); any ('left'|'right', 0.5) row
   *   there was already past legacy migration and must NOT be flipped back to 0.0/1.0.
   * - Stamp crop_focus_version = 1 on all existing rows so future upgrades never touch them again.
   */
  const cropBackfillMigrationId = '20261215_backfill_crop_focus_x';
  const hasCropBackfill = db
    .prepare('SELECT 1 FROM schema_migrations WHERE id = ?')
    .get(cropBackfillMigrationId);
  if (!hasCropBackfill) {
    db.exec('BEGIN');
    try {
      if (!hadCropFocusXColumn) {
        db.exec(`
          UPDATE clips
          SET crop_focus_x = CASE crop_focus
            WHEN 'left' THEN 0.0
            WHEN 'right' THEN 1.0
            ELSE crop_focus_x
          END,
          crop_focus_version = 1
          WHERE crop_focus_version = 0
            AND crop_focus IN ('left', 'right')
            AND ABS(crop_focus_x - 0.5) < 0.0001;
        `);
      }
      db.exec('UPDATE clips SET crop_focus_version = 1 WHERE crop_focus_version = 0;');
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
        cropBackfillMigrationId,
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const cropV2MigrationId = '20261215_crop_focus_v2';
  const hasCropV2 = db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(cropV2MigrationId);
  if (!hasCropV2) {
    db.exec('BEGIN');
    try {
      if (!hadCropFocusVersionColumn) {
        db.exec('UPDATE clips SET crop_focus_version = 1 WHERE crop_focus_version = 0;');
      }
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
        cropV2MigrationId,
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Upgrade pre-nullable SQLite tables where duration/resolution/fps had NOT NULL constraints.
  const ensureNullableColumnRebuild = () => {
    const sourceInfo = db.prepare('PRAGMA table_info(source_videos)').all() as Array<{
      name: string;
      notnull: number;
    }>;
    const needsSourceRebuild = sourceInfo.some(
      (col) =>
        ['duration_seconds', 'width', 'height', 'fps'].includes(col.name) && col.notnull === 1
    );

    const clipInfo = db.prepare('PRAGMA table_info(clips)').all() as Array<{
      name: string;
      notnull: number;
    }>;
    const needsClipsRebuild = clipInfo.some(
      (col) => col.name === 'source_duration' && col.notnull === 1
    );

    if (!needsSourceRebuild && !needsClipsRebuild) return;

    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN;');
    try {
      if (needsSourceRebuild) {
        const targetSourceCols = [
          'id',
          'campaign_id',
          'file_name',
          'file_path',
          'duration_seconds',
          'width',
          'height',
          'fps',
          'transcript_json',
          'transcribed_device',
          'transcript_is_mock',
          'terms_jargon',
          'adapter_mode',
          'created_at',
        ];
        const existingSourceColSet = new Set(sourceInfo.map((c) => c.name));
        const copySourceCols = targetSourceCols.filter((c) => existingSourceColSet.has(c));
        const copySourceList = copySourceCols.join(', ');
        db.exec(`
          CREATE TABLE source_videos__nullable_mig (
            id TEXT PRIMARY KEY,
            campaign_id TEXT,
            file_name TEXT NOT NULL,
            file_path TEXT NOT NULL DEFAULT '',
            duration_seconds REAL,
            width INTEGER,
            height INTEGER,
            fps REAL,
            transcript_json TEXT NOT NULL DEFAULT '[]',
            transcribed_device TEXT NOT NULL DEFAULT '',
            transcript_is_mock INTEGER NOT NULL DEFAULT 0,
            terms_jargon TEXT NOT NULL DEFAULT '',
            adapter_mode TEXT NOT NULL DEFAULT 'mock',
            created_at TEXT NOT NULL,
            FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE SET NULL
          );
          INSERT INTO source_videos__nullable_mig (${copySourceList})
          SELECT ${copySourceList}
          FROM source_videos;
          DROP TABLE source_videos;
          ALTER TABLE source_videos__nullable_mig RENAME TO source_videos;
        `);
      }

      if (needsClipsRebuild) {
        const targetClipCols = [
          'id',
          'campaign_id',
          'source_video_id',
          'title',
          'status',
          'source_file_name',
          'source_file_path',
          'source_duration',
          'start_seconds',
          'end_seconds',
          'transcript_text',
          'caption_style',
          'captions_enabled',
          'crop_focus',
          'crop_focus_x',
          'crop_focus_version',
          'trim_silence',
          'hook_text',
          'post_caption',
          'zoom_mode',
          'layout_mode',
          'overlay_asset_path',
          'key_moment_start',
          'key_moment_end',
          'key_moment_slow_mo',
          'key_moment_zoom',
          'zoom_center_x',
          'zoom_center_y',
          'loudness_normalize',
          'transcript_is_mock',
          'output_file_path',
          'adapter_mode',
          'export_notes',
          'created_at',
          'updated_at',
        ];
        const existingClipColSet = new Set(clipInfo.map((c) => c.name));
        const copyClipCols = targetClipCols.filter((c) => existingClipColSet.has(c));
        const copyClipList = copyClipCols.join(', ');
        db.exec(`
          CREATE TABLE clips__nullable_mig (
            id TEXT PRIMARY KEY,
            campaign_id TEXT NOT NULL,
            source_video_id TEXT,
            title TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('in_progress', 'ready', 'posted')),
            source_file_name TEXT NOT NULL DEFAULT '',
            source_file_path TEXT NOT NULL DEFAULT '',
            source_duration REAL,
            start_seconds REAL NOT NULL DEFAULT 0,
            end_seconds REAL NOT NULL DEFAULT 30,
            transcript_text TEXT NOT NULL DEFAULT '',
            caption_style TEXT NOT NULL DEFAULT 'bold-bottom',
            captions_enabled INTEGER NOT NULL DEFAULT 1,
            crop_focus TEXT NOT NULL DEFAULT 'center',
            crop_focus_x REAL NOT NULL DEFAULT 0.5,
            crop_focus_version INTEGER NOT NULL DEFAULT 0,
            trim_silence INTEGER NOT NULL DEFAULT 0,
            hook_text TEXT NOT NULL DEFAULT '',
            post_caption TEXT NOT NULL DEFAULT '',
            zoom_mode TEXT NOT NULL DEFAULT 'none',
            layout_mode TEXT NOT NULL DEFAULT 'single',
            overlay_asset_path TEXT NOT NULL DEFAULT '',
            key_moment_start REAL,
            key_moment_end REAL,
            key_moment_slow_mo REAL NOT NULL DEFAULT 1,
            key_moment_zoom INTEGER NOT NULL DEFAULT 0,
            zoom_center_x REAL NOT NULL DEFAULT 0.5,
            zoom_center_y REAL NOT NULL DEFAULT 0.5,
            loudness_normalize INTEGER NOT NULL DEFAULT 1,
            transcript_is_mock INTEGER NOT NULL DEFAULT 0,
            output_file_path TEXT NOT NULL DEFAULT '',
            adapter_mode TEXT NOT NULL DEFAULT 'mock',
            export_notes TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT '',
            FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
            FOREIGN KEY (source_video_id) REFERENCES source_videos(id) ON DELETE SET NULL
          );
          INSERT INTO clips__nullable_mig (${copyClipList})
          SELECT ${copyClipList}
          FROM clips;
          DROP TABLE clips;
          ALTER TABLE clips__nullable_mig RENAME TO clips;
        `);
      }

      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  };
  ensureNullableColumnRebuild();

  // Convert legacy 0 sentinels for unknown media metadata into SQL NULL (leave valid positive fps/dimensions intact).
  const nullSentinelsMigrationId = '20261215_null_unknown_media_sentinels';
  if (!db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(nullSentinelsMigrationId)) {
    db.exec('BEGIN');
    try {
      db.exec(`
        UPDATE source_videos SET duration_seconds = NULL WHERE duration_seconds IS NOT NULL AND duration_seconds <= 0;
        UPDATE source_videos SET width = NULL WHERE width IS NOT NULL AND width <= 0;
        UPDATE source_videos SET height = NULL WHERE height IS NOT NULL AND height <= 0;
        UPDATE source_videos SET fps = NULL WHERE fps IS NOT NULL AND fps <= 0;
        UPDATE clips SET source_duration = NULL WHERE source_duration IS NOT NULL AND source_duration <= 0;
      `);
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
        nullSentinelsMigrationId,
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Backfill transcript_is_mock for existing mock-transcribed rows.
  const mockTranscriptMigrationId = '20261215_flag_mock_transcripts';
  if (!db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(mockTranscriptMigrationId)) {
    db.exec('BEGIN');
    try {
      db.exec(`
        UPDATE source_videos
        SET transcript_is_mock = 1
        WHERE transcript_json != '[]'
          AND (
            LOWER(transcribed_device) = 'mock'
            OR (transcribed_device = '' AND adapter_mode = 'mock')
          );
      `);
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
        mockTranscriptMigrationId,
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  dbInstance = db;
  return db;
}

interface RawCampaignRow {
  id: string;
  name: string;
  link: string;
  pay_per_1k_views: number;
  budget: number;
  allowed_platforms: string;
  deadline: string;
  source_footage_link: string;
  required_overlay_text?: string;
  terms_jargon?: string;
  corrections_json?: string;
  status: CampaignStatus;
  created_at: string;
  updated_at: string;
}

interface RawRuleRow {
  id: string;
  campaign_id: string;
  rule_text: string;
  is_required: number;
  sort_order: number;
}

interface RawMaterialRow {
  id: string;
  campaign_id: string;
  file_name: string;
  file_path: string;
  material_type: CampaignMaterialType;
  file_size: number;
  notes: string;
  created_at: string;
}

interface CampaignMetricsRow {
  campaign_id: string;
  clips_in_progress: number;
  total_clips: number;
}

interface SubmissionMetricsRow {
  campaign_id: string;
  total_views: number;
  expected_earnings: number;
  received_earnings: number;
}

function parsePlatforms(jsonStr: string): Platform[] {
  try {
    const parsed = JSON.parse(jsonStr);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is Platform => ALL_PLATFORMS.includes(p as Platform));
  } catch {
    return [];
  }
}

function parseCorrectionsJson(jsonStr?: string): TranscriptCorrectionEntry[] {
  if (!jsonStr) return [];
  try {
    const parsed = JSON.parse(jsonStr);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const obj = item as Record<string, unknown>;
        const heard = typeof obj.heard === 'string' ? obj.heard.trim() : '';
        const correct = typeof obj.correct === 'string' ? obj.correct.trim() : '';
        if (!heard || !correct) return null;
        return { heard: heard.slice(0, 80), correct: correct.slice(0, 80) };
      })
      .filter((x): x is TranscriptCorrectionEntry => x !== null);
  } catch {
    return [];
  }
}

function sanitizeCorrectionsList(raw: unknown): TranscriptCorrectionEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: TranscriptCorrectionEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const heard = typeof obj.heard === 'string' ? obj.heard.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) : '';
    const correct = typeof obj.correct === 'string' ? obj.correct.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) : '';
    if (!heard || !correct) continue;
    const key = heard.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ heard, correct });
    if (out.length >= 100) break;
  }
  return out;
}

function resolveCropFocusPair(
  cropFocus?: CropFocus,
  cropFocusX?: number
): { cropFocus: CropFocus; cropFocusX: number } {
  if (cropFocusX !== undefined && cropFocusX !== null && Number.isFinite(Number(cropFocusX))) {
    const clampedX = Math.round(Math.max(0, Math.min(1, Number(cropFocusX))) * 1000) / 1000;
    const label: CropFocus = clampedX < 0.33 ? 'left' : clampedX > 0.67 ? 'right' : 'center';
    return { cropFocus: label, cropFocusX: clampedX };
  }
  const safeFocus: CropFocus =
    cropFocus === 'left' || cropFocus === 'right' ? cropFocus : 'center';
  const mappedX = safeFocus === 'left' ? 0 : safeFocus === 'right' ? 1 : 0.5;
  return { cropFocus: safeFocus, cropFocusX: mappedX };
}

export function listCampaigns(): Campaign[] {
  const db = getDb();

  const campaignRows = db
    .prepare('SELECT * FROM campaigns ORDER BY deadline ASC, created_at DESC')
    .all() as unknown as RawCampaignRow[];

  const ruleRows = db
    .prepare('SELECT * FROM campaign_rules ORDER BY sort_order ASC, id ASC')
    .all() as unknown as RawRuleRow[];

  const materialRows = db
    .prepare('SELECT * FROM campaign_materials ORDER BY created_at ASC, id ASC')
    .all() as unknown as RawMaterialRow[];

  const clipMetrics = db
    .prepare(`
      SELECT
        campaign_id,
        SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS clips_in_progress,
        COUNT(*) AS total_clips
      FROM clips
      GROUP BY campaign_id
    `)
    .all() as unknown as CampaignMetricsRow[];

  const submissionMetrics = db
    .prepare(`
      SELECT
        campaign_id,
        COALESCE(SUM(views), 0) AS total_views,
        COALESCE(SUM(CASE WHEN status = 'pending' THEN payout ELSE 0 END), 0) AS expected_earnings,
        COALESCE(SUM(CASE WHEN status = 'approved' THEN payout ELSE 0 END), 0) AS received_earnings
      FROM submissions
      GROUP BY campaign_id
    `)
    .all() as unknown as SubmissionMetricsRow[];

  const rulesByCampaign = new Map<string, CampaignRule[]>();
  for (const r of ruleRows) {
    const list = rulesByCampaign.get(r.campaign_id) ?? [];
    list.push({
      id: r.id,
      campaignId: r.campaign_id,
      ruleText: r.rule_text,
      isRequired: r.is_required === 1,
      sortOrder: r.sort_order,
    });
    rulesByCampaign.set(r.campaign_id, list);
  }

  const materialsByCampaign = new Map<string, CampaignMaterial[]>();
  for (const m of materialRows) {
    const list = materialsByCampaign.get(m.campaign_id) ?? [];
    list.push({
      id: m.id,
      campaignId: m.campaign_id,
      fileName: m.file_name,
      filePath: m.file_path,
      materialType: m.material_type === 'video' || m.material_type === 'brief' ? m.material_type : 'asset',
      fileSize: Number(m.file_size ?? 0),
      notes: m.notes,
      createdAt: m.created_at,
    });
    materialsByCampaign.set(m.campaign_id, list);
  }

  const clipMap = new Map<string, CampaignMetricsRow>();
  for (const c of clipMetrics) {
    clipMap.set(c.campaign_id, c);
  }

  const subMap = new Map<string, SubmissionMetricsRow>();
  for (const s of submissionMetrics) {
    subMap.set(s.campaign_id, s);
  }

  return campaignRows.map((row) => {
    const clips = clipMap.get(row.id);
    const subs = subMap.get(row.id);
    return {
      id: row.id,
      name: row.name,
      link: row.link,
      payPer1kViews: Number(row.pay_per_1k_views),
      budget: Number(row.budget),
      allowedPlatforms: parsePlatforms(row.allowed_platforms),
      deadline: row.deadline,
      sourceFootageLink: row.source_footage_link,
      requiredOverlayText: row.required_overlay_text ?? '',
      termsJargon: row.terms_jargon ?? '',
      correctionsDictionary: parseCorrectionsJson(row.corrections_json),
      status: row.status,
      rules: rulesByCampaign.get(row.id) ?? [],
      materials: materialsByCampaign.get(row.id) ?? [],
      clipsInProgressCount: Number(clips?.clips_in_progress ?? 0),
      totalClipsCount: Number(clips?.total_clips ?? 0),
      totalViews: Number(subs?.total_views ?? 0),
      expectedEarnings: Number(subs?.expected_earnings ?? 0),
      receivedEarnings: Number(subs?.received_earnings ?? 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}

export function getCampaignById(id: string): Campaign | null {
  return listCampaigns().find((c) => c.id === id) ?? null;
}

export function getDashboardSummary(): DashboardSummary {
  const db = getDb();

  const campRow = db
    .prepare(`
      SELECT
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_campaigns,
        COUNT(*) AS total_campaigns
      FROM campaigns
    `)
    .get() as { active_campaigns: number | null; total_campaigns: number | null };

  const clipRow = db
    .prepare(`
      SELECT SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS clips_in_progress
      FROM clips
    `)
    .get() as { clips_in_progress: number | null };

  const subRow = db
    .prepare(`
      SELECT
        COALESCE(SUM(views), 0) AS total_views,
        COALESCE(SUM(CASE WHEN status = 'pending' THEN payout ELSE 0 END), 0) AS expected_earnings,
        COALESCE(SUM(CASE WHEN status = 'approved' THEN payout ELSE 0 END), 0) AS received_earnings
      FROM submissions
    `)
    .get() as {
      total_views: number | null;
      expected_earnings: number | null;
      received_earnings: number | null;
    };

  return {
    activeCampaigns: Number(campRow.active_campaigns ?? 0),
    totalCampaigns: Number(campRow.total_campaigns ?? 0),
    clipsInProgress: Number(clipRow.clips_in_progress ?? 0),
    totalViews: Number(subRow.total_views ?? 0),
    expectedEarnings: Number(subRow.expected_earnings ?? 0),
    receivedEarnings: Number(subRow.received_earnings ?? 0),
  };
}

export function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function validateCampaignInput(payload: unknown): { ok: true; data: CampaignInput } | { ok: false; error: string } {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: 'Campaign payload must be a JSON object.' };
  }

  const p = payload as Record<string, unknown>;
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  if (!name || name.length > 140) {
    return { ok: false, error: 'Campaign name is required (1 to 140 characters).' };
  }

  const link = typeof p.link === 'string' ? p.link.trim() : '';
  if (link && !isValidHttpUrl(link)) {
    return { ok: false, error: 'Campaign link must be a valid http:// or https:// URL.' };
  }

  const sourceFootageLink = typeof p.sourceFootageLink === 'string' ? p.sourceFootageLink.trim() : '';
  if (sourceFootageLink && !isValidHttpUrl(sourceFootageLink)) {
    return { ok: false, error: 'Source footage link must be a valid http:// or https:// URL.' };
  }

  const requiredOverlayText =
    typeof p.requiredOverlayText === 'string'
      ? p.requiredOverlayText.replace(/[\r\n\t\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240)
      : '';
  const termsJargon =
    typeof p.termsJargon === 'string'
      ? p.termsJargon.replace(/[\r\n\t\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600)
      : '';
  const correctionsDictionary = sanitizeCorrectionsList(p.correctionsDictionary);

  const payPer1kViews = Number(p.payPer1kViews);
  if (!Number.isFinite(payPer1kViews) || payPer1kViews < 0 || payPer1kViews > 10000) {
    return { ok: false, error: 'Pay per 1,000 views must be a valid non-negative dollar amount.' };
  }

  const budget = Number(p.budget);
  if (!Number.isFinite(budget) || budget < 0 || budget > 100000000) {
    return { ok: false, error: 'Budget must be a valid non-negative dollar amount.' };
  }

  const rawPlatforms = Array.isArray(p.allowedPlatforms) ? p.allowedPlatforms : [];
  const allowedPlatforms = rawPlatforms.filter((item): item is Platform =>
    ALL_PLATFORMS.includes(item as Platform)
  );
  if (allowedPlatforms.length === 0) {
    return { ok: false, error: 'Select at least one allowed platform.' };
  }

  const deadline = typeof p.deadline === 'string' ? p.deadline.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline)) {
    return { ok: false, error: 'Deadline must be a valid date (YYYY-MM-DD).' };
  }

  const status = p.status;
  if (status !== 'active' && status !== 'paused' && status !== 'completed') {
    return { ok: false, error: 'Status must be active, paused, or completed.' };
  }

  const rawRules = Array.isArray(p.rules) ? p.rules : [];
  const rules = rawRules
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const r = item as Record<string, unknown>;
      const ruleText = typeof r.ruleText === 'string' ? r.ruleText.trim() : '';
      if (!ruleText) return null;
      return {
        id: typeof r.id === 'string' ? r.id : undefined,
        ruleText: ruleText.slice(0, 300),
        isRequired: Boolean(r.isRequired),
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  const rawMaterials = Array.isArray(p.materials) ? p.materials : [];
  const materials = rawMaterials
    .slice(0, 50)
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const m = item as Record<string, unknown>;
      const fileName = typeof m.fileName === 'string' ? m.fileName.trim() : '';
      if (!fileName) return null;
      const rawType = m.materialType;
      const materialType: CampaignMaterialType =
        rawType === 'video' || rawType === 'brief' ? rawType : 'asset';
      const filePath = typeof m.filePath === 'string' ? m.filePath.trim().slice(0, 500) : '';
      const fileSize = Number.isFinite(Number(m.fileSize)) ? Math.max(0, Math.round(Number(m.fileSize))) : 0;
      const notes = typeof m.notes === 'string' ? m.notes.trim().slice(0, 240) : '';
      return {
        id: typeof m.id === 'string' ? m.id : undefined,
        fileName: fileName.slice(0, 180),
        filePath,
        materialType,
        fileSize,
        notes,
      };
    })
    .filter((m): m is NonNullable<typeof m> => m !== null);

  return {
    ok: true,
    data: {
      name,
      link,
      payPer1kViews: Math.round(payPer1kViews * 100) / 100,
      budget: Math.round(budget * 100) / 100,
      allowedPlatforms,
      deadline,
      sourceFootageLink,
      requiredOverlayText: Object.prototype.hasOwnProperty.call(p, 'requiredOverlayText') && p.requiredOverlayText !== undefined
        ? requiredOverlayText
        : undefined,
      termsJargon: Object.prototype.hasOwnProperty.call(p, 'termsJargon') && p.termsJargon !== undefined
        ? termsJargon
        : undefined,
      correctionsDictionary: Object.prototype.hasOwnProperty.call(p, 'correctionsDictionary') && p.correctionsDictionary !== undefined
        ? correctionsDictionary
        : undefined,
      status,
      rules,
      materials: Array.isArray(p.materials) ? materials : undefined,
    },
  };
}

export function validateCampaignUpdateInput(
  payload: unknown,
  existing: Campaign
): { ok: true; data: CampaignInput } | { ok: false; error: string } {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: 'Campaign payload must be a JSON object.' };
  }

  const p = payload as Record<string, unknown>;
  const hasField = (key: string): boolean =>
    Object.prototype.hasOwnProperty.call(p, key) && p[key] !== undefined;

  const merged: Record<string, unknown> = {
    name: hasField('name') ? p.name : existing.name,
    link: hasField('link') ? p.link : existing.link,
    payPer1kViews: hasField('payPer1kViews') ? p.payPer1kViews : existing.payPer1kViews,
    budget: hasField('budget') ? p.budget : existing.budget,
    allowedPlatforms: hasField('allowedPlatforms') ? p.allowedPlatforms : existing.allowedPlatforms,
    deadline: hasField('deadline') ? p.deadline : existing.deadline,
    sourceFootageLink: hasField('sourceFootageLink') ? p.sourceFootageLink : existing.sourceFootageLink,
    requiredOverlayText: hasField('requiredOverlayText')
      ? p.requiredOverlayText
      : existing.requiredOverlayText,
    termsJargon: hasField('termsJargon') ? p.termsJargon : existing.termsJargon,
    correctionsDictionary: hasField('correctionsDictionary')
      ? p.correctionsDictionary
      : existing.correctionsDictionary,
    status: hasField('status') ? p.status : existing.status,
    rules: hasField('rules')
      ? p.rules
      : existing.rules.map((r) => ({ id: r.id, ruleText: r.ruleText, isRequired: r.isRequired })),
  };

  if (hasField('materials')) {
    merged.materials = p.materials;
  }

  return validateCampaignInput(merged);
}

export function createCampaign(input: CampaignInput): Campaign {
  const db = getDb();
  const id = `cmp_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();

  const insertCampaign = db.prepare(`
    INSERT INTO campaigns (
      id, name, link, pay_per_1k_views, budget, allowed_platforms,
      deadline, source_footage_link, required_overlay_text, terms_jargon, corrections_json, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertRule = db.prepare(`
    INSERT INTO campaign_rules (id, campaign_id, rule_text, is_required, sort_order)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertMaterial = db.prepare(`
    INSERT INTO campaign_materials (id, campaign_id, file_name, file_path, material_type, file_size, notes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN');
  try {
    insertCampaign.run(
      id,
      input.name,
      input.link,
      input.payPer1kViews,
      input.budget,
      JSON.stringify(input.allowedPlatforms),
      input.deadline,
      input.sourceFootageLink,
      (input.requiredOverlayText ?? '').trim().slice(0, 240),
      (input.termsJargon ?? '').trim().slice(0, 600),
      JSON.stringify(sanitizeCorrectionsList(input.correctionsDictionary)),
      input.status,
      now,
      now
    );

    input.rules.forEach((rule, index) => {
      insertRule.run(
        `rule_${crypto.randomUUID().slice(0, 10)}`,
        id,
        rule.ruleText,
        rule.isRequired ? 1 : 0,
        index
      );
    });

    (input.materials ?? []).forEach((mat) => {
      insertMaterial.run(
        `mat_${crypto.randomUUID().slice(0, 10)}`,
        id,
        mat.fileName,
        mat.filePath || mat.fileName,
        mat.materialType,
        mat.fileSize ?? 0,
        mat.notes ?? '',
        now
      );
    });

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const created = getCampaignById(id);
  if (!created) {
    throw new Error('Failed to load newly created campaign.');
  }
  return created;
}

export function updateCampaign(id: string, input: CampaignInput): Campaign | null {
  const db = getDb();
  const existing = db.prepare('SELECT id FROM campaigns WHERE id = ?').get(id) as { id: string } | undefined;
  if (!existing) return null;

  const now = new Date().toISOString();

  const existingFull = getCampaignById(id);
  const nextRequiredOverlay =
    input.requiredOverlayText !== undefined
      ? input.requiredOverlayText.trim().slice(0, 240)
      : existingFull?.requiredOverlayText ?? '';
  const nextTermsJargon =
    input.termsJargon !== undefined
      ? input.termsJargon.trim().slice(0, 600)
      : existingFull?.termsJargon ?? '';
  const nextCorrections =
    input.correctionsDictionary !== undefined
      ? sanitizeCorrectionsList(input.correctionsDictionary)
      : existingFull?.correctionsDictionary ?? [];

  const updateStmt = db.prepare(`
    UPDATE campaigns
    SET name = ?,
        link = ?,
        pay_per_1k_views = ?,
        budget = ?,
        allowed_platforms = ?,
        deadline = ?,
        source_footage_link = ?,
        required_overlay_text = ?,
        terms_jargon = ?,
        corrections_json = ?,
        status = ?,
        updated_at = ?
    WHERE id = ?
  `);

  const listRulesStmt = db.prepare('SELECT id, rule_text FROM campaign_rules WHERE campaign_id = ?');
  const deleteRuleStmt = db.prepare('DELETE FROM campaign_rules WHERE id = ?');
  const updateRuleStmt = db.prepare(
    'UPDATE campaign_rules SET rule_text = ?, is_required = ?, sort_order = ? WHERE id = ?'
  );
  const insertRuleStmt = db.prepare(`
    INSERT INTO campaign_rules (id, campaign_id, rule_text, is_required, sort_order)
    VALUES (?, ?, ?, ?, ?)
  `);
  const deleteMaterialsStmt = db.prepare('DELETE FROM campaign_materials WHERE campaign_id = ?');
  const insertMaterialStmt = db.prepare(`
    INSERT INTO campaign_materials (id, campaign_id, file_name, file_path, material_type, file_size, notes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN');
  try {
    updateStmt.run(
      input.name,
      input.link,
      input.payPer1kViews,
      input.budget,
      JSON.stringify(input.allowedPlatforms),
      input.deadline,
      input.sourceFootageLink,
      nextRequiredOverlay,
      nextTermsJargon,
      JSON.stringify(nextCorrections),
      input.status,
      now,
      id
    );

    // Keep existing rule rows: deleting one cascades to every clip's checklist tick.
    const unused = new Map(
      (listRulesStmt.all(id) as unknown as Array<{ id: string; rule_text: string }>).map((r) => [r.id, r.rule_text])
    );
    // Match by id first, then by identical text (imports send no ids).
    const keptIds = input.rules.map((rule) => (rule.id && unused.delete(rule.id) ? rule.id : null));
    input.rules.forEach((rule, index) => {
      let ruleId = keptIds[index];
      if (!ruleId) {
        ruleId = [...unused].find(([, text]) => text === rule.ruleText)?.[0] ?? null;
        if (ruleId) unused.delete(ruleId);
      }
      if (ruleId) {
        updateRuleStmt.run(rule.ruleText, rule.isRequired ? 1 : 0, index, ruleId);
      } else {
        insertRuleStmt.run(
          `rule_${crypto.randomUUID().slice(0, 10)}`,
          id,
          rule.ruleText,
          rule.isRequired ? 1 : 0,
          index
        );
      }
    });
    for (const staleId of unused.keys()) deleteRuleStmt.run(staleId);

    if (input.materials !== undefined) {
      deleteMaterialsStmt.run(id);
      input.materials.forEach((mat) => {
        const matId = mat.id && mat.id.startsWith('mat_') ? mat.id : `mat_${crypto.randomUUID().slice(0, 10)}`;
        insertMaterialStmt.run(
          matId,
          id,
          mat.fileName,
          mat.filePath || mat.fileName,
          mat.materialType,
          mat.fileSize ?? 0,
          mat.notes ?? '',
          now
        );
      });
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return getCampaignById(id);
}

export function deleteCampaign(id: string): boolean {
  const db = getDb();
  const result = db.prepare('DELETE FROM campaigns WHERE id = ?').run(id);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Stage 2: Source Videos, Clips & Per-Clip Rule Checklists
// ---------------------------------------------------------------------------

interface RawSourceVideoRow {
  id: string;
  campaign_id: string | null;
  file_name: string;
  file_path: string;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  transcript_json: string;
  transcribed_device: string;
  transcript_is_mock?: number;
  terms_jargon?: string;
  adapter_mode: 'mock' | 'local';
  created_at: string;
}

function mapSourceVideoRow(row: RawSourceVideoRow): SourceVideo {
  let segments: TranscriptSegmentSuggestion[] = [];
  try {
    const parsed = JSON.parse(row.transcript_json);
    if (Array.isArray(parsed)) segments = parsed;
  } catch {
    segments = [];
  }
  const transcriptIsMock =
    Boolean(row.transcript_is_mock === 1) ||
    row.transcribed_device.toLowerCase() === 'mock' ||
    segments.some((s) => Boolean(s?.isMock));
  return {
    id: row.id,
    campaignId: row.campaign_id,
    fileName: row.file_name,
    filePath: row.file_path,
    durationSeconds: toPositiveOrNull(row.duration_seconds),
    width: toPositiveOrNull(row.width),
    height: toPositiveOrNull(row.height),
    fps: toPositiveOrNull(row.fps),
    segments,
    transcribedDevice: row.transcribed_device,
    transcriptIsMock,
    termsJargon: row.terms_jargon ?? '',
    adapterMode: row.adapter_mode === 'local' ? 'local' : 'mock',
    createdAt: row.created_at,
  };
}

export function listSourceVideos(): SourceVideo[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM source_videos ORDER BY created_at DESC')
    .all() as unknown as RawSourceVideoRow[];
  return rows.map(mapSourceVideoRow);
}

export function getSourceVideoById(id: string): SourceVideo | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM source_videos WHERE id = ?')
    .get(id) as unknown as RawSourceVideoRow | undefined;
  return row ? mapSourceVideoRow(row) : null;
}

export function createSourceVideo(input: {
  campaignId: string | null;
  fileName: string;
  filePath: string;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  termsJargon?: string;
  adapterMode: 'mock' | 'local';
}): SourceVideo {
  const db = getDb();
  const id = `vid_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO source_videos (
      id, campaign_id, file_name, file_path, duration_seconds, width, height, fps,
      transcript_json, transcribed_device, transcript_is_mock, terms_jargon, adapter_mode, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', '', 0, ?, ?, ?)
  `).run(
    id,
    input.campaignId,
    input.fileName,
    input.filePath,
    toPositiveOrNull(input.durationSeconds),
    toPositiveOrNull(input.width),
    toPositiveOrNull(input.height),
    toPositiveOrNull(input.fps),
    (input.termsJargon ?? '').trim().slice(0, 600),
    input.adapterMode,
    now
  );

  const created = getSourceVideoById(id);
  if (!created) throw new Error('Failed to create source video record.');
  return created;
}

export function saveSourceVideoTranscript(
  id: string,
  segments: TranscriptSegmentSuggestion[],
  deviceUsed: string,
  adapterMode: 'mock' | 'local',
  termsJargon?: string,
  isMock?: boolean
): SourceVideo | null {
  const db = getDb();
  const mockFlag =
    isMock !== undefined
      ? isMock
      : deviceUsed.toLowerCase() === 'mock' || segments.some((s) => Boolean(s?.isMock));
  const res =
    termsJargon !== undefined
      ? db
          .prepare(`
            UPDATE source_videos
            SET transcript_json = ?, transcribed_device = ?, transcript_is_mock = ?, adapter_mode = ?, terms_jargon = ?
            WHERE id = ?
          `)
          .run(
            JSON.stringify(segments),
            deviceUsed,
            mockFlag ? 1 : 0,
            adapterMode,
            termsJargon.trim().slice(0, 600),
            id
          )
      : db
          .prepare(`
            UPDATE source_videos
            SET transcript_json = ?, transcribed_device = ?, transcript_is_mock = ?, adapter_mode = ?
            WHERE id = ?
          `)
          .run(JSON.stringify(segments), deviceUsed, mockFlag ? 1 : 0, adapterMode, id);
  if (res.changes === 0) return null;
  return getSourceVideoById(id);
}

export function updateSourceVideoTerms(id: string, termsJargon: string): SourceVideo | null {
  const db = getDb();
  const res = db
    .prepare('UPDATE source_videos SET terms_jargon = ? WHERE id = ?')
    .run(termsJargon.trim().slice(0, 600), id);
  if (res.changes === 0) return null;
  return getSourceVideoById(id);
}

export function deleteSourceVideo(id: string): boolean {
  const db = getDb();
  const res = db.prepare('DELETE FROM source_videos WHERE id = ?').run(id);
  return res.changes > 0;
}

interface RawClipRow {
  id: string;
  campaign_id: string;
  campaign_name: string;
  source_video_id: string | null;
  title: string;
  status: ClipStatus;
  source_file_name: string;
  source_file_path: string;
  source_duration: number | null;
  start_seconds: number;
  end_seconds: number;
  transcript_text: string;
  caption_style: CaptionStyle;
  captions_enabled: number;
  crop_focus: CropFocus;
  crop_focus_x?: number;
  crop_focus_version?: number;
  trim_silence: number;
  hook_text: string;
  post_caption: string;
  zoom_mode: string;
  layout_mode: string;
  overlay_asset_path: string;
  key_moment_start: number | null;
  key_moment_end: number | null;
  key_moment_slow_mo: number;
  key_moment_zoom: number;
  zoom_center_x: number;
  zoom_center_y: number;
  loudness_normalize?: number;
  transcript_is_mock?: number;
  sv_transcript_is_mock?: number | null;
  sv_transcribed_device?: string | null;
  output_file_path: string;
  adapter_mode: 'mock' | 'local';
  export_notes: string;
  created_at: string;
  updated_at: string;
}

interface RawClipCheckRow {
  clip_id: string;
  rule_id: string;
  checked: number;
}

function getCampaignMaxLengthSeconds(db: DatabaseSync, campaignId: string): number {
  const ruleRows = db
    .prepare('SELECT rule_text FROM campaign_rules WHERE campaign_id = ?')
    .all(campaignId) as unknown as Array<{ rule_text: string }>;
  return parseCampaignLengthBounds(ruleRows.map((r) => r.rule_text)).maxSeconds;
}

function resolveClipMockStatus(row: {
  transcript_is_mock?: number | null;
  sv_transcript_is_mock?: number | null;
  sv_transcribed_device?: string | null;
}): boolean {
  return Boolean(
    row.transcript_is_mock === 1 ||
      row.sv_transcript_is_mock === 1 ||
      (row.sv_transcribed_device || '').toLowerCase() === 'mock'
  );
}

export function isClipMockTranscript(clipId: string): boolean {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT c.transcript_is_mock, sv.transcript_is_mock AS sv_transcript_is_mock, sv.transcribed_device AS sv_transcribed_device
      FROM clips c
      LEFT JOIN source_videos sv ON sv.id = c.source_video_id
      WHERE c.id = ?
    `)
    .get(clipId) as
    | {
        transcript_is_mock?: number | null;
        sv_transcript_is_mock?: number | null;
        sv_transcribed_device?: string | null;
      }
    | undefined;
  return row ? resolveClipMockStatus(row) : false;
}

function getChecklistForClip(
  db: DatabaseSync,
  clipId: string,
  campaignId: string
): ClipRuleChecklistItem[] {
  const rules = db
    .prepare('SELECT id, rule_text, is_required FROM campaign_rules WHERE campaign_id = ? ORDER BY sort_order ASC, id ASC')
    .all(campaignId) as unknown as Array<{ id: string; rule_text: string; is_required: number }>;

  const checks = db
    .prepare('SELECT clip_id, rule_id, checked FROM clip_rule_checks WHERE clip_id = ?')
    .all(clipId) as unknown as RawClipCheckRow[];

  const checkedMap = new Map<string, boolean>();
  for (const c of checks) {
    checkedMap.set(c.rule_id, c.checked === 1);
  }

  return rules.map((r) => ({
    ruleId: r.id,
    ruleText: r.rule_text,
    isRequired: r.is_required === 1,
    checked: checkedMap.get(r.id) ?? false,
  }));
}

export function listClips(campaignId?: string): Clip[] {
  const db = getDb();
  const baseQuery = `
    SELECT c.*, camp.name AS campaign_name,
      sv.transcript_is_mock AS sv_transcript_is_mock,
      sv.transcribed_device AS sv_transcribed_device
    FROM clips c
    JOIN campaigns camp ON camp.id = c.campaign_id
    LEFT JOIN source_videos sv ON sv.id = c.source_video_id
    ${campaignId ? 'WHERE c.campaign_id = ?' : ''}
    ORDER BY c.created_at DESC
  `;
  const rows = (
    campaignId
      ? db.prepare(baseQuery).all(campaignId)
      : db.prepare(baseQuery).all()
  ) as unknown as RawClipRow[];

  return rows.map((row) => {
    const resolvedCrop = resolveCropFocusPair(
      (row.crop_focus === 'left' || row.crop_focus === 'right' ? row.crop_focus : 'center') as CropFocus,
      row.crop_focus_x
    );
    return {
      id: row.id,
      campaignId: row.campaign_id,
      campaignName: row.campaign_name,
      sourceVideoId: row.source_video_id,
      title: row.title,
      status: row.status,
      sourceFileName: row.source_file_name,
      sourceFilePath: row.source_file_path,
      sourceDuration: toPositiveOrNull(row.source_duration),
      startSeconds: Number(row.start_seconds),
      endSeconds: Number(row.end_seconds),
      transcriptText: row.transcript_text,
      captionStyle: (row.caption_style || 'bold-bottom') as CaptionStyle,
      captionsEnabled: row.captions_enabled === 1,
      cropFocus: resolvedCrop.cropFocus,
      cropFocusX: resolvedCrop.cropFocusX,
      trimSilence: row.trim_silence === 1,
      hookText: row.hook_text || '',
      postCaption: row.post_caption || '',
      zoomMode: (row.zoom_mode === 'slow-push' || row.zoom_mode === 'punch-in' ? row.zoom_mode : 'none') as VideoZoomMode,
      layoutMode: (row.layout_mode === 'split-screen' ? 'split-screen' : 'single') as VideoLayoutMode,
      overlayAssetPath: row.overlay_asset_path || '',
      keyMomentStart: row.key_moment_start !== null && row.key_moment_start !== undefined ? Number(row.key_moment_start) : null,
      keyMomentEnd: row.key_moment_end !== null && row.key_moment_end !== undefined ? Number(row.key_moment_end) : null,
      keyMomentSlowMo: (row.key_moment_slow_mo === 0.75 || row.key_moment_slow_mo === 0.5 ? row.key_moment_slow_mo : 1) as KeyMomentSlowMo,
      keyMomentZoom: row.key_moment_zoom === 1,
      zoomCenterX: Number.isFinite(Number(row.zoom_center_x)) ? Number(row.zoom_center_x) : 0.5,
      zoomCenterY: Number.isFinite(Number(row.zoom_center_y)) ? Number(row.zoom_center_y) : 0.5,
      loudnessNormalize: row.loudness_normalize === undefined || row.loudness_normalize === null ? true : row.loudness_normalize === 1,
      transcriptIsMock: resolveClipMockStatus(row),
      outputFilePath: row.output_file_path,
      adapterMode: row.adapter_mode === 'local' ? 'local' : 'mock',
      exportNotes: row.export_notes,
      ruleChecklist: getChecklistForClip(db, row.id, row.campaign_id),
      createdAt: row.created_at,
      updatedAt: row.updated_at || row.created_at,
    };
  });
}

export function getClipById(id: string): Clip | null {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT c.*, camp.name AS campaign_name,
        sv.transcript_is_mock AS sv_transcript_is_mock,
        sv.transcribed_device AS sv_transcribed_device
      FROM clips c
      JOIN campaigns camp ON camp.id = c.campaign_id
      LEFT JOIN source_videos sv ON sv.id = c.source_video_id
      WHERE c.id = ?
    `)
    .get(id) as unknown as RawClipRow | undefined;

  if (!row) return null;

  const resolvedCrop = resolveCropFocusPair(
    (row.crop_focus === 'left' || row.crop_focus === 'right' ? row.crop_focus : 'center') as CropFocus,
    row.crop_focus_x
  );

  return {
    id: row.id,
    campaignId: row.campaign_id,
    campaignName: row.campaign_name,
    sourceVideoId: row.source_video_id,
    title: row.title,
    status: row.status,
    sourceFileName: row.source_file_name,
    sourceFilePath: row.source_file_path,
    sourceDuration: toPositiveOrNull(row.source_duration),
    startSeconds: Number(row.start_seconds),
    endSeconds: Number(row.end_seconds),
    transcriptText: row.transcript_text,
    captionStyle: (row.caption_style || 'bold-bottom') as CaptionStyle,
    captionsEnabled: row.captions_enabled === 1,
    cropFocus: resolvedCrop.cropFocus,
    cropFocusX: resolvedCrop.cropFocusX,
    trimSilence: row.trim_silence === 1,
    hookText: row.hook_text || '',
    postCaption: row.post_caption || '',
    zoomMode: (row.zoom_mode === 'slow-push' || row.zoom_mode === 'punch-in' ? row.zoom_mode : 'none') as VideoZoomMode,
    layoutMode: (row.layout_mode === 'split-screen' ? 'split-screen' : 'single') as VideoLayoutMode,
    overlayAssetPath: row.overlay_asset_path || '',
    keyMomentStart: row.key_moment_start !== null && row.key_moment_start !== undefined ? Number(row.key_moment_start) : null,
    keyMomentEnd: row.key_moment_end !== null && row.key_moment_end !== undefined ? Number(row.key_moment_end) : null,
    keyMomentSlowMo: (row.key_moment_slow_mo === 0.75 || row.key_moment_slow_mo === 0.5 ? row.key_moment_slow_mo : 1) as KeyMomentSlowMo,
    keyMomentZoom: row.key_moment_zoom === 1,
    zoomCenterX: Number.isFinite(Number(row.zoom_center_x)) ? Number(row.zoom_center_x) : 0.5,
    zoomCenterY: Number.isFinite(Number(row.zoom_center_y)) ? Number(row.zoom_center_y) : 0.5,
    loudnessNormalize: row.loudness_normalize === undefined || row.loudness_normalize === null ? true : row.loudness_normalize === 1,
    transcriptIsMock: resolveClipMockStatus(row),
    outputFilePath: row.output_file_path,
    adapterMode: row.adapter_mode === 'local' ? 'local' : 'mock',
    exportNotes: row.export_notes,
    ruleChecklist: getChecklistForClip(db, row.id, row.campaign_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
  };
}

export function createClip(input: ClipCreateInput): Clip {
  const db = getDb();
  const campaign = db.prepare('SELECT id FROM campaigns WHERE id = ?').get(input.campaignId) as { id: string } | undefined;
  if (!campaign) {
    throw new Error('Selected campaign does not exist.');
  }

  const sourceVideo = input.sourceVideoId ? getSourceVideoById(input.sourceVideoId) : null;
  const resolvedSourceDuration = toPositiveOrNull(input.sourceDuration) ?? sourceVideo?.durationSeconds ?? null;
  const campaignMaxSeconds = getCampaignMaxLengthSeconds(db, input.campaignId);
  const rawStart = Number.isFinite(Number(input.startSeconds)) ? Math.max(0, Number(input.startSeconds)) : 0;
  const rawEnd = Number.isFinite(Number(input.endSeconds))
    ? Math.max(rawStart + 1, Number(input.endSeconds))
    : rawStart + Math.min(30, campaignMaxSeconds);
  const clampedWindow = clampCandidateEditWindow({
    currentStart: rawStart,
    currentEnd: rawEnd,
    patchStart: rawStart,
    patchEnd: rawEnd,
    sourceDuration: resolvedSourceDuration,
    campaignMaxSeconds,
  });

  const isMockTranscript = Boolean(
    input.transcriptIsMock ||
      sourceVideo?.transcriptIsMock ||
      (sourceVideo?.transcribedDevice || '').toLowerCase() === 'mock'
  );

  const id = `clip_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  const start = clampedWindow.startSeconds;
  const end = clampedWindow.endSeconds;
  const zoomMode: VideoZoomMode =
    input.zoomMode === 'slow-push' || input.zoomMode === 'punch-in' ? input.zoomMode : 'none';
  const layoutMode: VideoLayoutMode =
    input.layoutMode === 'split-screen' ? 'split-screen' : 'single';
  const keyMomentSlowMo: KeyMomentSlowMo =
    input.keyMomentSlowMo === 0.75 || input.keyMomentSlowMo === 0.5 ? input.keyMomentSlowMo : 1;
  const kmStart =
    input.keyMomentStart !== undefined && input.keyMomentStart !== null && Number.isFinite(Number(input.keyMomentStart))
      ? Math.max(start, Math.min(end, Number(input.keyMomentStart)))
      : null;
  const kmEnd =
    kmStart !== null &&
    input.keyMomentEnd !== undefined &&
    input.keyMomentEnd !== null &&
    Number.isFinite(Number(input.keyMomentEnd))
      ? Math.max(kmStart, Math.min(end, kmStart + 3, Number(input.keyMomentEnd)))
      : null;
  const zoomCenterX = Number.isFinite(Number(input.zoomCenterX))
    ? Math.max(0.05, Math.min(0.95, Number(input.zoomCenterX)))
    : 0.5;
  const zoomCenterY = Number.isFinite(Number(input.zoomCenterY))
    ? Math.max(0.05, Math.min(0.95, Number(input.zoomCenterY)))
    : 0.5;

  const resolvedCrop = resolveCropFocusPair(input.cropFocus, input.cropFocusX);

  db.prepare(`
    INSERT INTO clips (
      id, campaign_id, source_video_id, title, status,
      source_file_name, source_file_path, source_duration,
      start_seconds, end_seconds, transcript_text,
      caption_style, captions_enabled, crop_focus, crop_focus_x, crop_focus_version, trim_silence,
      hook_text, post_caption, zoom_mode, layout_mode, overlay_asset_path,
      key_moment_start, key_moment_end, key_moment_slow_mo, key_moment_zoom, zoom_center_x, zoom_center_y,
      loudness_normalize, transcript_is_mock, output_file_path, adapter_mode, export_notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'mock', '', ?, ?)
  `).run(
    id,
    input.campaignId,
    input.sourceVideoId ?? null,
    input.title.trim().slice(0, 140),
    input.sourceFileName.trim(),
    input.sourceFilePath.trim(),
    resolvedSourceDuration,
    Math.round(start * 100) / 100,
    Math.round(end * 100) / 100,
    input.transcriptText.trim(),
    input.captionStyle ?? 'bold-bottom',
    input.captionsEnabled === false ? 0 : 1,
    resolvedCrop.cropFocus,
    resolvedCrop.cropFocusX,
    input.trimSilence ? 1 : 0,
    typeof input.hookText === 'string' ? input.hookText.trim().slice(0, 90) : '',
    typeof input.postCaption === 'string' ? input.postCaption.trim().slice(0, 800) : '',
    zoomMode,
    layoutMode,
    typeof input.overlayAssetPath === 'string' ? input.overlayAssetPath.trim().slice(0, 500) : '',
    kmStart !== null ? Math.round(kmStart * 100) / 100 : null,
    kmEnd !== null ? Math.round(kmEnd * 100) / 100 : null,
    keyMomentSlowMo,
    input.keyMomentZoom ? 1 : 0,
    Math.round(zoomCenterX * 1000) / 1000,
    Math.round(zoomCenterY * 1000) / 1000,
    input.loudnessNormalize === false ? 0 : 1,
    isMockTranscript ? 1 : 0,
    now,
    now
  );

  const created = getClipById(id);
  if (!created) throw new Error('Failed to create clip.');
  return created;
}

export function updateClip(id: string, patch: ClipUpdateInput): Clip | null {
  const existing = getClipById(id);
  if (!existing) return null;

  if ((patch.status === 'ready' || patch.status === 'posted') && existing.transcriptIsMock) {
    throw new Error(MOCK_TRANSCRIPT_BLOCK_ERROR);
  }

  const db = getDb();
  const nextTitle = typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim().slice(0, 140) : existing.title;
  const sourceVideo = existing.sourceVideoId ? getSourceVideoById(existing.sourceVideoId) : null;
  const resolvedSourceDuration = existing.sourceDuration ?? sourceVideo?.durationSeconds ?? null;
  let nextStart = existing.startSeconds;
  let nextEnd = existing.endSeconds;
  if (patch.startSeconds !== undefined || patch.endSeconds !== undefined) {
    const campaignMaxSeconds = getCampaignMaxLengthSeconds(db, existing.campaignId);
    const clamped = clampCandidateEditWindow({
      currentStart: existing.startSeconds,
      currentEnd: existing.endSeconds,
      patchStart:
        patch.startSeconds !== undefined && Number.isFinite(Number(patch.startSeconds))
          ? Number(patch.startSeconds)
          : undefined,
      patchEnd:
        patch.endSeconds !== undefined && Number.isFinite(Number(patch.endSeconds))
          ? Number(patch.endSeconds)
          : undefined,
      sourceDuration: resolvedSourceDuration,
      campaignMaxSeconds,
    });
    nextStart = clamped.startSeconds;
    nextEnd = clamped.endSeconds;
  }
  const nextTranscript = patch.transcriptText !== undefined ? patch.transcriptText : existing.transcriptText;
  const nextStyle = patch.captionStyle ?? existing.captionStyle;
  const nextCaptionsEnabled = patch.captionsEnabled !== undefined ? patch.captionsEnabled : existing.captionsEnabled;
  const hasValidCropX =
    patch.cropFocusX !== undefined &&
    patch.cropFocusX !== null &&
    Number.isFinite(Number(patch.cropFocusX));
  const resolvedCrop = hasValidCropX
    ? resolveCropFocusPair(patch.cropFocus, patch.cropFocusX)
    : patch.cropFocus !== undefined
      ? resolveCropFocusPair(patch.cropFocus, undefined)
      : resolveCropFocusPair(existing.cropFocus, existing.cropFocusX);
  const nextCropFocus = resolvedCrop.cropFocus;
  const nextCropFocusX = resolvedCrop.cropFocusX;
  const nextTrimSilence = patch.trimSilence !== undefined ? patch.trimSilence : existing.trimSilence;
  const nextHookText = patch.hookText !== undefined ? patch.hookText.trim().slice(0, 90) : existing.hookText;
  const nextPostCaption = patch.postCaption !== undefined ? patch.postCaption.trim().slice(0, 800) : existing.postCaption;
  const nextZoomMode: VideoZoomMode =
    patch.zoomMode === 'none' || patch.zoomMode === 'slow-push' || patch.zoomMode === 'punch-in'
      ? patch.zoomMode
      : existing.zoomMode;
  const nextLayoutMode: VideoLayoutMode =
    patch.layoutMode === 'single' || patch.layoutMode === 'split-screen'
      ? patch.layoutMode
      : existing.layoutMode;
  const nextOverlayAssetPath =
    patch.overlayAssetPath !== undefined ? patch.overlayAssetPath.trim().slice(0, 500) : existing.overlayAssetPath;
  const rawKmStart =
    patch.keyMomentStart !== undefined ? patch.keyMomentStart : existing.keyMomentStart;
  const nextKmStart =
    rawKmStart !== null && rawKmStart !== undefined && Number.isFinite(Number(rawKmStart))
      ? Math.round(Math.max(nextStart, Math.min(nextEnd, Number(rawKmStart))) * 100) / 100
      : null;
  const rawKmEnd =
    patch.keyMomentEnd !== undefined ? patch.keyMomentEnd : existing.keyMomentEnd;
  const nextKmEnd =
    nextKmStart !== null && rawKmEnd !== null && rawKmEnd !== undefined && Number.isFinite(Number(rawKmEnd))
      ? Math.round(Math.max(nextKmStart, Math.min(nextEnd, nextKmStart + 3, Number(rawKmEnd))) * 100) / 100
      : null;
  const nextKmSlowMo: KeyMomentSlowMo =
    patch.keyMomentSlowMo === 1 || patch.keyMomentSlowMo === 0.75 || patch.keyMomentSlowMo === 0.5
      ? patch.keyMomentSlowMo
      : existing.keyMomentSlowMo;
  const nextKmZoom =
    patch.keyMomentZoom !== undefined ? Boolean(patch.keyMomentZoom) : existing.keyMomentZoom;
  const nextZoomCenterX =
    patch.zoomCenterX !== undefined && Number.isFinite(Number(patch.zoomCenterX))
      ? Math.round(Math.max(0.05, Math.min(0.95, Number(patch.zoomCenterX))) * 1000) / 1000
      : existing.zoomCenterX;
  const nextZoomCenterY =
    patch.zoomCenterY !== undefined && Number.isFinite(Number(patch.zoomCenterY))
      ? Math.round(Math.max(0.05, Math.min(0.95, Number(patch.zoomCenterY))) * 1000) / 1000
      : existing.zoomCenterY;
  const nextLoudnessNormalize =
    patch.loudnessNormalize !== undefined ? Boolean(patch.loudnessNormalize) : existing.loudnessNormalize;
  const nextStatus = patch.status ?? existing.status;
  const now = new Date().toISOString();

  db.prepare(`
    UPDATE clips
    SET title = ?,
        start_seconds = ?,
        end_seconds = ?,
        transcript_text = ?,
        caption_style = ?,
        captions_enabled = ?,
        crop_focus = ?,
        crop_focus_x = ?,
        crop_focus_version = 1,
        trim_silence = ?,
        hook_text = ?,
        post_caption = ?,
        zoom_mode = ?,
        layout_mode = ?,
        overlay_asset_path = ?,
        key_moment_start = ?,
        key_moment_end = ?,
        key_moment_slow_mo = ?,
        key_moment_zoom = ?,
        zoom_center_x = ?,
        zoom_center_y = ?,
        loudness_normalize = ?,
        status = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    nextTitle,
    Math.round(nextStart * 100) / 100,
    Math.round(nextEnd * 100) / 100,
    nextTranscript,
    nextStyle,
    nextCaptionsEnabled ? 1 : 0,
    nextCropFocus,
    nextCropFocusX,
    nextTrimSilence ? 1 : 0,
    nextHookText,
    nextPostCaption,
    nextZoomMode,
    nextLayoutMode,
    nextOverlayAssetPath,
    nextKmStart,
    nextKmEnd,
    nextKmSlowMo,
    nextKmZoom ? 1 : 0,
    nextZoomCenterX,
    nextZoomCenterY,
    nextLoudnessNormalize ? 1 : 0,
    nextStatus,
    now,
    id
  );

  return getClipById(id);
}

export function markClipExported(
  id: string,
  outputFilePath: string,
  adapterMode: 'mock' | 'local',
  exportNotes: string
): Clip | null {
  if (isClipMockTranscript(id)) {
    throw new Error(MOCK_TRANSCRIPT_BLOCK_ERROR);
  }
  const db = getDb();
  const now = new Date().toISOString();
  const res = db
    .prepare(`
      UPDATE clips
      SET status = 'ready',
          output_file_path = ?,
          adapter_mode = ?,
          export_notes = ?,
          updated_at = ?
      WHERE id = ?
    `)
    .run(outputFilePath, adapterMode, exportNotes, now, id);
  if (res.changes === 0) return null;
  return getClipById(id);
}

export function setClipRuleChecked(clipId: string, ruleId: string, checked: boolean): Clip | null {
  const clip = getClipById(clipId);
  if (!clip) return null;

  const db = getDb();
  db.prepare(`
    INSERT INTO clip_rule_checks (clip_id, rule_id, checked)
    VALUES (?, ?, ?)
    ON CONFLICT(clip_id, rule_id) DO UPDATE SET checked = excluded.checked
  `).run(clipId, ruleId, checked ? 1 : 0);

  return getClipById(clipId);
}

export function deleteClip(id: string): boolean {
  const db = getDb();
  const res = db.prepare('DELETE FROM clips WHERE id = ?').run(id);
  return res.changes > 0;
}

// ---------------------------------------------------------------------------
// Stage 3: Publishing Queue (Review Gate + Manual Posting)
// ---------------------------------------------------------------------------

interface RawPublishQueueRow {
  id: string;
  clip_id: string;
  campaign_id: string;
  campaign_name: string;
  allowed_platforms: string;
  clip_title: string;
  clip_status: ClipStatus;
  clip_transcript_is_mock?: number | null;
  sv_transcript_is_mock?: number | null;
  sv_transcribed_device?: string | null;
  output_file_path: string;
  source_file_name: string;
  title: string;
  caption: string;
  hashtags: string;
  platform: Platform;
  planned_date: string;
  review_status: PublishReviewStatus;
  post_url: string;
  approved_at: string;
  posted_at: string;
  created_at: string;
  updated_at: string;
}

function mapPublishQueueRow(row: RawPublishQueueRow): PublishQueueItem {
  return {
    id: row.id,
    clipId: row.clip_id,
    campaignId: row.campaign_id,
    campaignName: row.campaign_name,
    clipTitle: row.clip_title,
    clipStatus: row.clip_status,
    clipTranscriptIsMock: resolveClipMockStatus({
      transcript_is_mock: row.clip_transcript_is_mock,
      sv_transcript_is_mock: row.sv_transcript_is_mock,
      sv_transcribed_device: row.sv_transcribed_device,
    }),
    outputFilePath: row.output_file_path,
    sourceFileName: row.source_file_name,
    allowedPlatforms: parsePlatforms(row.allowed_platforms),
    title: row.title,
    caption: row.caption,
    hashtags: row.hashtags,
    platform: row.platform,
    plannedDate: row.planned_date,
    reviewStatus: row.review_status,
    postUrl: row.post_url,
    approvedAt: row.approved_at,
    postedAt: row.posted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listPublishQueueItems(): PublishQueueItem[] {
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT
        q.*,
        camp.name AS campaign_name,
        camp.allowed_platforms AS allowed_platforms,
        c.title AS clip_title,
        c.status AS clip_status,
        c.transcript_is_mock AS clip_transcript_is_mock,
        sv.transcript_is_mock AS sv_transcript_is_mock,
        sv.transcribed_device AS sv_transcribed_device,
        c.output_file_path AS output_file_path,
        c.source_file_name AS source_file_name
      FROM publish_queue_items q
      JOIN campaigns camp ON camp.id = q.campaign_id
      JOIN clips c ON c.id = q.clip_id
      LEFT JOIN source_videos sv ON sv.id = c.source_video_id
      ORDER BY
        CASE q.review_status
          WHEN 'approved' THEN 0
          WHEN 'pending_review' THEN 1
          ELSE 2
        END,
        q.planned_date ASC,
        q.created_at DESC
    `)
    .all() as unknown as RawPublishQueueRow[];

  return rows.map(mapPublishQueueRow);
}

export function getPublishQueueItemById(id: string): PublishQueueItem | null {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT
        q.*,
        camp.name AS campaign_name,
        camp.allowed_platforms AS allowed_platforms,
        c.title AS clip_title,
        c.status AS clip_status,
        c.transcript_is_mock AS clip_transcript_is_mock,
        sv.transcript_is_mock AS sv_transcript_is_mock,
        sv.transcribed_device AS sv_transcribed_device,
        c.output_file_path AS output_file_path,
        c.source_file_name AS source_file_name
      FROM publish_queue_items q
      JOIN campaigns camp ON camp.id = q.campaign_id
      JOIN clips c ON c.id = q.clip_id
      LEFT JOIN source_videos sv ON sv.id = c.source_video_id
      WHERE q.id = ?
    `)
    .get(id) as unknown as RawPublishQueueRow | undefined;

  return row ? mapPublishQueueRow(row) : null;
}

export function createPublishQueueItem(input: PublishQueueCreateInput): PublishQueueItem {
  const db = getDb();
  const clip = getClipById(input.clipId);
  if (!clip) {
    throw new Error('Selected clip does not exist.');
  }
  if (clip.transcriptIsMock) {
    throw new Error(MOCK_TRANSCRIPT_BLOCK_ERROR);
  }

  if (!ALL_PLATFORMS.includes(input.platform)) {
    throw new Error('Invalid platform selected.');
  }

  const title = input.title.trim().slice(0, 140);
  if (!title) {
    throw new Error('Post title is required.');
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.plannedDate)) {
    throw new Error('Planned date must be YYYY-MM-DD.');
  }

  const id = `pub_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO publish_queue_items (
      id, clip_id, campaign_id, title, caption, hashtags,
      platform, planned_date, review_status, post_url,
      approved_at, posted_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', '', '', '', ?, ?)
  `).run(
    id,
    clip.id,
    clip.campaignId,
    title,
    input.caption.trim(),
    input.hashtags.trim(),
    input.platform,
    input.plannedDate,
    now,
    now
  );

  const created = getPublishQueueItemById(id);
  if (!created) throw new Error('Failed to create publish queue item.');
  return created;
}

export function updatePublishQueueItem(id: string, patch: PublishQueueUpdateInput): PublishQueueItem | null {
  const existing = getPublishQueueItemById(id);
  if (!existing) return null;

  const db = getDb();
  const nextTitle =
    typeof patch.title === 'string' && patch.title.trim()
      ? patch.title.trim().slice(0, 140)
      : existing.title;
  const nextCaption = patch.caption !== undefined ? patch.caption.trim() : existing.caption;
  const nextHashtags = patch.hashtags !== undefined ? patch.hashtags.trim() : existing.hashtags;
  const nextPlatform =
    patch.platform && ALL_PLATFORMS.includes(patch.platform) ? patch.platform : existing.platform;
  const nextPlannedDate =
    patch.plannedDate && /^\d{4}-\d{2}-\d{2}$/.test(patch.plannedDate)
      ? patch.plannedDate
      : existing.plannedDate;

  const now = new Date().toISOString();

  db.prepare(`
    UPDATE publish_queue_items
    SET title = ?,
        caption = ?,
        hashtags = ?,
        platform = ?,
        planned_date = ?,
        updated_at = ?
    WHERE id = ?
  `).run(nextTitle, nextCaption, nextHashtags, nextPlatform, nextPlannedDate, now, id);

  return getPublishQueueItemById(id);
}

export function setPublishQueueApproval(id: string, approved: boolean): PublishQueueItem | null {
  const existing = getPublishQueueItemById(id);
  if (!existing) return null;
  if (existing.reviewStatus === 'posted') {
    throw new Error('Posted items cannot change approval status.');
  }
  if (approved && (existing.clipTranscriptIsMock || isClipMockTranscript(existing.clipId))) {
    throw new Error(MOCK_TRANSCRIPT_BLOCK_ERROR);
  }

  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE publish_queue_items
    SET review_status = ?,
        approved_at = ?,
        updated_at = ?
    WHERE id = ?
  `).run(approved ? 'approved' : 'pending_review', approved ? now : '', now, id);

  return getPublishQueueItemById(id);
}

export function markPublishQueueItemPosted(id: string, postUrl: string): PublishQueueItem | null {
  const existing = getPublishQueueItemById(id);
  if (!existing) return null;
  if (existing.clipTranscriptIsMock || isClipMockTranscript(existing.clipId)) {
    throw new Error(MOCK_TRANSCRIPT_BLOCK_ERROR);
  }

  if (existing.reviewStatus !== 'approved') {
    throw new Error('Review and approve this clip before marking it as posted.');
  }

  const trimmedUrl = postUrl.trim();
  if (!trimmedUrl || !isValidHttpUrl(trimmedUrl)) {
    throw new Error('Post link must be a valid http:// or https:// URL.');
  }

  const db = getDb();
  const now = new Date().toISOString();

  db.exec('BEGIN');
  try {
    db.prepare(`
      UPDATE publish_queue_items
      SET review_status = 'posted',
          post_url = ?,
          posted_at = ?,
          updated_at = ?
      WHERE id = ?
    `).run(trimmedUrl, now, now, id);

    db.prepare(`
      UPDATE clips
      SET status = 'posted',
          updated_at = ?
      WHERE id = ?
    `).run(now, existing.clipId);

    const existingSub = db
      .prepare('SELECT id FROM submissions WHERE queue_item_id = ?')
      .get(id) as { id: string } | undefined;

    if (!existingSub) {
      db.prepare(`
        INSERT INTO submissions (
          id, campaign_id, queue_item_id, post_title, post_url,
          platform, posted_date, views, status, payout, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'pending', 0, '', ?, ?)
      `).run(
        `sub_${crypto.randomUUID().slice(0, 10)}`,
        existing.campaignId,
        id,
        existing.title,
        trimmedUrl,
        existing.platform,
        now.slice(0, 10),
        now,
        now
      );
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return getPublishQueueItemById(id);
}

export function deletePublishQueueItem(id: string): boolean {
  const db = getDb();
  const res = db.prepare('DELETE FROM publish_queue_items WHERE id = ?').run(id);
  return res.changes > 0;
}

// ---------------------------------------------------------------------------
// Stage 4: Earnings Tracking & Ledger Aggregations
// ---------------------------------------------------------------------------

interface RawSubmissionRow {
  id: string;
  campaign_id: string;
  campaign_name: string;
  campaign_pay_per_1k: number;
  queue_item_id: string | null;
  queue_title: string | null;
  queue_post_url: string | null;
  post_title: string;
  post_url: string;
  platform: Platform;
  posted_date: string;
  views: number;
  status: SubmissionStatus;
  payout: number;
  notes: string;
  created_at: string;
  updated_at: string;
}

function mapSubmissionRow(row: RawSubmissionRow): EarningsSubmission {
  const postedDate = row.posted_date || row.created_at.slice(0, 10);
  return {
    id: row.id,
    campaignId: row.campaign_id,
    campaignName: row.campaign_name,
    campaignPayPer1k: Number(row.campaign_pay_per_1k),
    queueItemId: row.queue_item_id,
    postTitle: row.post_title || row.queue_title || 'Posted Clip',
    postUrl: row.post_url || row.queue_post_url || '',
    platform: row.platform,
    postedDate,
    views: Number(row.views),
    status: row.status,
    payout: Number(row.payout),
    notes: row.notes || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
  };
}

export function listSubmissions(): EarningsSubmission[] {
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT
        s.*,
        camp.name AS campaign_name,
        camp.pay_per_1k_views AS campaign_pay_per_1k,
        q.title AS queue_title,
        q.post_url AS queue_post_url
      FROM submissions s
      JOIN campaigns camp ON camp.id = s.campaign_id
      LEFT JOIN publish_queue_items q ON q.id = s.queue_item_id
      ORDER BY COALESCE(NULLIF(s.posted_date, ''), substr(s.created_at, 1, 10)) DESC, s.created_at DESC
    `)
    .all() as unknown as RawSubmissionRow[];

  return rows.map(mapSubmissionRow);
}

export function getSubmissionById(id: string): EarningsSubmission | null {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT
        s.*,
        camp.name AS campaign_name,
        camp.pay_per_1k_views AS campaign_pay_per_1k,
        q.title AS queue_title,
        q.post_url AS queue_post_url
      FROM submissions s
      JOIN campaigns camp ON camp.id = s.campaign_id
      LEFT JOIN publish_queue_items q ON q.id = s.queue_item_id
      WHERE s.id = ?
    `)
    .get(id) as unknown as RawSubmissionRow | undefined;

  return row ? mapSubmissionRow(row) : null;
}

export function getEarningsLedger(filters?: {
  campaignId?: string;
  platform?: Platform | 'All';
  status?: SubmissionStatus | 'all';
  month?: string;
}): EarningsLedgerResponse {
  const allSubmissions = listSubmissions();

  const submissions = allSubmissions.filter((sub) => {
    if (filters?.campaignId && filters.campaignId !== 'all' && sub.campaignId !== filters.campaignId) {
      return false;
    }
    if (filters?.platform && filters.platform !== 'All' && sub.platform !== filters.platform) {
      return false;
    }
    if (filters?.status && filters.status !== 'all' && sub.status !== filters.status) {
      return false;
    }
    if (filters?.month && filters.month !== 'all' && sub.postedDate.slice(0, 7) !== filters.month) {
      return false;
    }
    return true;
  });

  let totalViews = 0;
  let pendingPayout = 0;
  let approvedPayout = 0;
  let pendingCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;

  const campaignMap = new Map<string, EarningsBreakdownRow>();
  const platformMap = new Map<string, EarningsBreakdownRow>();
  const monthMap = new Map<string, EarningsBreakdownRow>();

  function accumulate(
    map: Map<string, EarningsBreakdownRow>,
    key: string,
    label: string,
    sub: EarningsSubmission
  ) {
    const entry = map.get(key) ?? {
      key,
      label,
      postCount: 0,
      totalViews: 0,
      pendingPayout: 0,
      approvedPayout: 0,
    };
    entry.postCount += 1;
    entry.totalViews += sub.views;
    if (sub.status === 'pending') entry.pendingPayout += sub.payout;
    if (sub.status === 'approved') entry.approvedPayout += sub.payout;
    map.set(key, entry);
  }

  for (const sub of submissions) {
    totalViews += sub.views;
    if (sub.status === 'pending') {
      pendingPayout += sub.payout;
      pendingCount += 1;
    } else if (sub.status === 'approved') {
      approvedPayout += sub.payout;
      approvedCount += 1;
    } else {
      rejectedCount += 1;
    }

    accumulate(campaignMap, sub.campaignId, sub.campaignName, sub);
    accumulate(platformMap, sub.platform, sub.platform, sub);
    const monthKey = sub.postedDate.slice(0, 7);
    accumulate(monthMap, monthKey, monthKey, sub);
  }

  const byCampaign = Array.from(campaignMap.values()).sort(
    (a, b) => b.approvedPayout + b.pendingPayout - (a.approvedPayout + a.pendingPayout)
  );
  const byPlatform = Array.from(platformMap.values()).sort(
    (a, b) => b.totalViews - a.totalViews
  );
  const byMonth = Array.from(monthMap.values()).sort((a, b) => b.key.localeCompare(a.key));

  return {
    submissions,
    totals: {
      totalPosts: submissions.length,
      totalViews,
      pendingPayout: Math.round(pendingPayout * 100) / 100,
      approvedPayout: Math.round(approvedPayout * 100) / 100,
      pendingCount,
      approvedCount,
      rejectedCount,
    },
    byCampaign,
    byPlatform,
    byMonth,
  };
}

export function createSubmission(input: EarningsSubmissionCreateInput): EarningsSubmission {
  const db = getDb();
  const campaign = getCampaignById(input.campaignId);
  if (!campaign) {
    throw new Error('Selected campaign does not exist.');
  }
  if (!ALL_PLATFORMS.includes(input.platform)) {
    throw new Error('Invalid platform selected.');
  }
  if (input.status !== 'pending' && input.status !== 'approved' && input.status !== 'rejected') {
    throw new Error('Invalid submission status.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.postedDate)) {
    throw new Error('Posted date must be YYYY-MM-DD.');
  }
  const postUrl = input.postUrl.trim();
  if (postUrl && !isValidHttpUrl(postUrl)) {
    throw new Error('Post URL must be a valid http:// or https:// link.');
  }

  const views = Math.max(0, Math.round(Number(input.views) || 0));
  const payout = Math.max(0, Math.round((Number(input.payout) || 0) * 100) / 100);
  const postTitle = input.postTitle.trim().slice(0, 140) || 'Manual Post Entry';

  const id = `sub_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO submissions (
      id, campaign_id, queue_item_id, post_title, post_url,
      platform, posted_date, views, status, payout, notes, created_at, updated_at
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.campaignId,
    postTitle,
    postUrl,
    input.platform,
    input.postedDate,
    views,
    input.status,
    payout,
    input.notes.trim().slice(0, 500),
    now,
    now
  );

  const created = getSubmissionById(id);
  if (!created) throw new Error('Failed to create submission record.');
  return created;
}

export function updateSubmission(
  id: string,
  patch: EarningsSubmissionUpdateInput
): EarningsSubmission | null {
  const existing = getSubmissionById(id);
  if (!existing) return null;

  const nextCampaignId = patch.campaignId && getCampaignById(patch.campaignId)
    ? patch.campaignId
    : existing.campaignId;
  const nextPlatform =
    patch.platform && ALL_PLATFORMS.includes(patch.platform) ? patch.platform : existing.platform;
  const nextStatus =
    patch.status === 'pending' || patch.status === 'approved' || patch.status === 'rejected'
      ? patch.status
      : existing.status;

  let nextPostedDate = existing.postedDate;
  if (patch.postedDate !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(patch.postedDate)) {
      throw new Error('Posted date must be YYYY-MM-DD.');
    }
    nextPostedDate = patch.postedDate;
  }

  let nextPostUrl = existing.postUrl;
  if (patch.postUrl !== undefined) {
    const trimmed = patch.postUrl.trim();
    if (trimmed && !isValidHttpUrl(trimmed)) {
      throw new Error('Post URL must be a valid http:// or https:// link.');
    }
    nextPostUrl = trimmed;
  }

  const nextTitle =
    patch.postTitle !== undefined
      ? patch.postTitle.trim().slice(0, 140) || existing.postTitle
      : existing.postTitle;
  const nextViews =
    patch.views !== undefined ? Math.max(0, Math.round(Number(patch.views) || 0)) : existing.views;
  const nextPayout =
    patch.payout !== undefined
      ? Math.max(0, Math.round((Number(patch.payout) || 0) * 100) / 100)
      : existing.payout;
  const nextNotes =
    patch.notes !== undefined ? patch.notes.trim().slice(0, 500) : existing.notes;
  const now = new Date().toISOString();

  const db = getDb();
  db.prepare(`
    UPDATE submissions
    SET campaign_id = ?,
        post_title = ?,
        post_url = ?,
        platform = ?,
        posted_date = ?,
        views = ?,
        status = ?,
        payout = ?,
        notes = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    nextCampaignId,
    nextTitle,
    nextPostUrl,
    nextPlatform,
    nextPostedDate,
    nextViews,
    nextStatus,
    nextPayout,
    nextNotes,
    now,
    id
  );

  return getSubmissionById(id);
}

export function deleteSubmission(id: string): boolean {
  const db = getDb();
  const res = db.prepare('DELETE FROM submissions WHERE id = ?').run(id);
  return res.changes > 0;
}

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  // Prevent CSV spreadsheet formula injection on text cells starting with =, +, -, @, tab, CR
  const safe =
    typeof value === 'string' && /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildEarningsCsv(submissions: EarningsSubmission[]): string {
  const headers = [
    'ID',
    'Posted Date',
    'Campaign',
    'Post Title',
    'Platform',
    'Views',
    'Submission Status',
    'Payout USD',
    'Post URL',
    'Notes',
  ];
  const lines = [headers.join(',')];

  for (const sub of submissions) {
    lines.push(
      [
        escapeCsvCell(sub.id),
        escapeCsvCell(sub.postedDate),
        escapeCsvCell(sub.campaignName),
        escapeCsvCell(sub.postTitle),
        escapeCsvCell(sub.platform),
        escapeCsvCell(sub.views),
        escapeCsvCell(sub.status),
        escapeCsvCell(sub.payout.toFixed(2)),
        escapeCsvCell(sub.postUrl),
        escapeCsvCell(sub.notes),
      ].join(',')
    );
  }

  return lines.join('\r\n');
}

// ---------------------------------------------------------------------------
// Local Workspace Backup & Restore
// ---------------------------------------------------------------------------

export function exportWorkspaceBackup(): WorkspaceBackupData {
  const db = getDb();
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    tables: {
      campaigns: db.prepare('SELECT * FROM campaigns ORDER BY created_at ASC').all() as Record<string, unknown>[],
      campaign_rules: db.prepare('SELECT * FROM campaign_rules ORDER BY sort_order ASC').all() as Record<string, unknown>[],
      campaign_materials: db.prepare('SELECT * FROM campaign_materials ORDER BY created_at ASC').all() as Record<string, unknown>[],
      source_videos: db.prepare('SELECT * FROM source_videos ORDER BY created_at ASC').all() as Record<string, unknown>[],
      clips: db.prepare('SELECT * FROM clips ORDER BY created_at ASC').all() as Record<string, unknown>[],
      clip_rule_checks: db.prepare('SELECT * FROM clip_rule_checks').all() as Record<string, unknown>[],
      publish_queue_items: db.prepare('SELECT * FROM publish_queue_items ORDER BY created_at ASC').all() as Record<string, unknown>[],
      submissions: db.prepare('SELECT * FROM submissions ORDER BY created_at ASC').all() as Record<string, unknown>[],
    },
  };
}

export function restoreWorkspaceBackup(raw: unknown): {
  campaigns: number;
  clips: number;
  queueItems: number;
  submissions: number;
} {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid backup payload.');
  }
  const parsed = raw as Partial<WorkspaceBackupData>;
  if (parsed.version !== 1 || !parsed.tables || typeof parsed.tables !== 'object') {
    throw new Error('Unsupported backup format or version.');
  }
  const tables = parsed.tables;
  const requiredArrays = [
    tables.campaigns,
    tables.campaign_rules,
    tables.source_videos,
    tables.clips,
    tables.clip_rule_checks,
    tables.publish_queue_items,
    tables.submissions,
  ];
  if (requiredArrays.some((arr) => !Array.isArray(arr))) {
    throw new Error('Backup file is missing required workspace tables.');
  }

  const db = getDb();
  db.exec('BEGIN');
  try {
    db.exec(`
      DELETE FROM submissions;
      DELETE FROM publish_queue_items;
      DELETE FROM clip_rule_checks;
      DELETE FROM clips;
      DELETE FROM source_videos;
      DELETE FROM campaign_materials;
      DELETE FROM campaign_rules;
      DELETE FROM campaigns;
    `);

    const insCampaign = db.prepare(`
      INSERT INTO campaigns (id, name, link, pay_per_1k_views, budget, allowed_platforms, deadline, source_footage_link, required_overlay_text, terms_jargon, corrections_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of tables.campaigns) {
      insCampaign.run(
        String(r.id),
        String(r.name),
        String(r.link ?? ''),
        Number(r.pay_per_1k_views ?? 0),
        Number(r.budget ?? 0),
        String(r.allowed_platforms ?? '[]'),
        String(r.deadline ?? ''),
        String(r.source_footage_link ?? ''),
        String(r.required_overlay_text ?? ''),
        String(r.terms_jargon ?? ''),
        String(r.corrections_json ?? '[]'),
        String(r.status ?? 'active'),
        String(r.created_at ?? new Date().toISOString()),
        String(r.updated_at ?? new Date().toISOString())
      );
    }

    const insRule = db.prepare(`
      INSERT INTO campaign_rules (id, campaign_id, rule_text, is_required, sort_order)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const r of tables.campaign_rules) {
      insRule.run(String(r.id), String(r.campaign_id), String(r.rule_text), Number(r.is_required ?? 1), Number(r.sort_order ?? 0));
    }

    if (Array.isArray(tables.campaign_materials)) {
      const insMat = db.prepare(`
        INSERT INTO campaign_materials (id, campaign_id, file_name, file_path, material_type, file_size, notes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const m of tables.campaign_materials) {
        insMat.run(
          String(m.id),
          String(m.campaign_id),
          String(m.file_name ?? ''),
          String(m.file_path ?? ''),
          String(m.material_type ?? 'asset'),
          Number(m.file_size ?? 0),
          String(m.notes ?? ''),
          String(m.created_at ?? new Date().toISOString())
        );
      }
    }

    const insVideo = db.prepare(`
      INSERT INTO source_videos (id, campaign_id, file_name, file_path, duration_seconds, width, height, fps, transcript_json, transcribed_device, transcript_is_mock, terms_jargon, adapter_mode, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of tables.source_videos) {
      const transcribedDevice = String(r.transcribed_device ?? '');
      const adapterMode = String(r.adapter_mode ?? 'mock');
      const transcriptJson = String(r.transcript_json ?? '[]');
      const isMockTranscript =
        r.transcript_is_mock !== undefined && r.transcript_is_mock !== null
          ? Number(r.transcript_is_mock) ? 1 : 0
          : transcriptJson !== '[]' &&
              (transcribedDevice.toLowerCase() === 'mock' ||
                (transcribedDevice === '' && adapterMode === 'mock'))
            ? 1
            : 0;
      insVideo.run(
        String(r.id),
        r.campaign_id ? String(r.campaign_id) : null,
        String(r.file_name),
        String(r.file_path ?? ''),
        toPositiveOrNull(r.duration_seconds),
        toPositiveOrNull(r.width),
        toPositiveOrNull(r.height),
        toPositiveOrNull(r.fps),
        transcriptJson,
        transcribedDevice,
        isMockTranscript,
        String(r.terms_jargon ?? ''),
        adapterMode,
        String(r.created_at ?? new Date().toISOString())
      );
    }

    const insClip = db.prepare(`
      INSERT INTO clips (id, campaign_id, source_video_id, title, status, source_file_name, source_file_path, source_duration, start_seconds, end_seconds, transcript_text, caption_style, captions_enabled, crop_focus, crop_focus_x, crop_focus_version, trim_silence, hook_text, post_caption, zoom_mode, layout_mode, overlay_asset_path, key_moment_start, key_moment_end, key_moment_slow_mo, key_moment_zoom, zoom_center_x, zoom_center_y, loudness_normalize, transcript_is_mock, output_file_path, adapter_mode, export_notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of tables.clips) {
      const rawCropFocus = (r.crop_focus === 'left' || r.crop_focus === 'right' ? r.crop_focus : 'center') as CropFocus;
      const hasNumericCropX =
        r.crop_focus_x !== undefined &&
        r.crop_focus_x !== null &&
        r.crop_focus_x !== '' &&
        Number.isFinite(Number(r.crop_focus_x));
      const parsedCropX = hasNumericCropX ? Number(r.crop_focus_x) : undefined;
      const rawVersion = r.crop_focus_version;
      const backupCropVersion =
        rawVersion !== undefined && rawVersion !== null && rawVersion !== '' && Number.isFinite(Number(rawVersion))
          ? Math.max(0, Math.floor(Number(rawVersion)))
          : 0;
      // Restore rule based on crop_focus_version:
      // - Version 0 (legacy backups omitting crop_focus_version):
      //   If crop_focus_x is missing OR equals sentinel 0.5 with ('left'|'right'), map label -> 0.0/1.0.
      //   Otherwise preserve explicit numeric crop_focus_x. Upgrade row to crop_focus_version = 1.
      // - Version >= 1 (slider-aware backups):
      //   Preserve explicit numeric crop_focus_x directly—even if ('left'|'right') intentionally has x = 0.5.
      //   Only fall back to label when crop_focus_x is missing/non-finite.
      const isLegacyLeftRightAtHalf =
        backupCropVersion === 0 &&
        parsedCropX !== undefined &&
        Math.abs(parsedCropX - 0.5) < 0.0001 &&
        (rawCropFocus === 'left' || rawCropFocus === 'right');
      const restoredCrop = resolveCropFocusPair(
        rawCropFocus,
        isLegacyLeftRightAtHalf ? undefined : parsedCropX
      );
      const restoredVersion = backupCropVersion >= 1 ? backupCropVersion : 1;
      const restoredStart = Number.isFinite(Number(r.start_seconds)) ? Math.max(0, Number(r.start_seconds)) : 0;
      const restoredEnd =
        r.end_seconds !== undefined && r.end_seconds !== null && Number.isFinite(Number(r.end_seconds))
          ? Math.max(restoredStart + 0.5, Number(r.end_seconds))
          : restoredStart + 30;
      insClip.run(
        String(r.id),
        String(r.campaign_id),
        r.source_video_id ? String(r.source_video_id) : null,
        String(r.title),
        String(r.status ?? 'in_progress'),
        String(r.source_file_name ?? ''),
        String(r.source_file_path ?? ''),
        toPositiveOrNull(r.source_duration),
        restoredStart,
        restoredEnd,
        String(r.transcript_text ?? ''),
        String(r.caption_style ?? 'bold-bottom'),
        Number(r.captions_enabled ?? 1),
        restoredCrop.cropFocus,
        restoredCrop.cropFocusX,
        restoredVersion,
        Number(r.trim_silence ?? 0),
        String(r.hook_text ?? ''),
        String(r.post_caption ?? ''),
        String(r.zoom_mode ?? 'none'),
        String(r.layout_mode ?? 'single'),
        String(r.overlay_asset_path ?? ''),
        r.key_moment_start !== null && r.key_moment_start !== undefined ? Number(r.key_moment_start) : null,
        r.key_moment_end !== null && r.key_moment_end !== undefined ? Number(r.key_moment_end) : null,
        Number(r.key_moment_slow_mo ?? 1),
        Number(r.key_moment_zoom ?? 0),
        Number(r.zoom_center_x ?? 0.5),
        Number(r.zoom_center_y ?? 0.5),
        r.loudness_normalize === undefined || r.loudness_normalize === null ? 1 : Number(r.loudness_normalize),
        r.transcript_is_mock !== undefined && r.transcript_is_mock !== null
          ? Number(r.transcript_is_mock) ? 1 : 0
          : 0,
        String(r.output_file_path ?? ''),
        String(r.adapter_mode ?? 'mock'),
        String(r.export_notes ?? ''),
        String(r.created_at ?? new Date().toISOString()),
        String(r.updated_at ?? new Date().toISOString())
      );
    }

    const insCheck = db.prepare(`
      INSERT INTO clip_rule_checks (clip_id, rule_id, checked)
      VALUES (?, ?, ?)
    `);
    for (const r of tables.clip_rule_checks) {
      insCheck.run(String(r.clip_id), String(r.rule_id), Number(r.checked ?? 0));
    }

    const insQueue = db.prepare(`
      INSERT INTO publish_queue_items (id, clip_id, campaign_id, title, caption, hashtags, platform, planned_date, review_status, post_url, approved_at, posted_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of tables.publish_queue_items) {
      insQueue.run(
        String(r.id),
        String(r.clip_id),
        String(r.campaign_id),
        String(r.title),
        String(r.caption ?? ''),
        String(r.hashtags ?? ''),
        String(r.platform),
        String(r.planned_date),
        String(r.review_status ?? 'pending_review'),
        String(r.post_url ?? ''),
        String(r.approved_at ?? ''),
        String(r.posted_at ?? ''),
        String(r.created_at ?? new Date().toISOString()),
        String(r.updated_at ?? new Date().toISOString())
      );
    }

    const insSub = db.prepare(`
      INSERT INTO submissions (id, campaign_id, queue_item_id, post_title, post_url, platform, posted_date, views, status, payout, notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of tables.submissions) {
      insSub.run(
        String(r.id),
        String(r.campaign_id),
        r.queue_item_id ? String(r.queue_item_id) : null,
        String(r.post_title ?? ''),
        String(r.post_url ?? ''),
        String(r.platform),
        String(r.posted_date ?? ''),
        Number(r.views ?? 0),
        String(r.status ?? 'pending'),
        Number(r.payout ?? 0),
        String(r.notes ?? ''),
        String(r.created_at ?? new Date().toISOString()),
        String(r.updated_at ?? new Date().toISOString())
      );
    }

    db.exec('COMMIT');
    return {
      campaigns: tables.campaigns.length,
      clips: tables.clips.length,
      queueItems: tables.publish_queue_items.length,
      submissions: tables.submissions.length,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}



