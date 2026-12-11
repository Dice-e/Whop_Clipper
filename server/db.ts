import crypto from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  Campaign,
  CampaignInput,
  CampaignRule,
  CampaignStatus,
  CaptionStyle,
  Clip,
  ClipCreateInput,
  ClipRuleChecklistItem,
  ClipStatus,
  ClipUpdateInput,
  DashboardSummary,
  Platform,
  SourceVideo,
  TranscriptSegmentSuggestion,
} from '../src/types/clipper.ts';
import { ALL_PLATFORMS } from '../src/types/clipper.ts';
import { getDbPath } from './paths.ts';

let dbInstance: DatabaseSync | null = null;

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  const exists = columns.some((c) => c.name === column);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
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

    CREATE TABLE IF NOT EXISTS source_videos (
      id TEXT PRIMARY KEY,
      campaign_id TEXT,
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL DEFAULT '',
      duration_seconds REAL NOT NULL DEFAULT 0,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      fps REAL NOT NULL DEFAULT 30,
      transcript_json TEXT NOT NULL DEFAULT '[]',
      transcribed_device TEXT NOT NULL DEFAULT '',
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
      source_duration REAL NOT NULL DEFAULT 0,
      start_seconds REAL NOT NULL DEFAULT 0,
      end_seconds REAL NOT NULL DEFAULT 30,
      transcript_text TEXT NOT NULL DEFAULT '',
      caption_style TEXT NOT NULL DEFAULT 'bold-bottom',
      captions_enabled INTEGER NOT NULL DEFAULT 1,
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

    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      views INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
      payout REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    );
  `);

  // Idempotent column migrations for existing Stage 1 databases
  ensureColumn(db, 'clips', 'source_video_id', 'TEXT');
  ensureColumn(db, 'clips', 'source_file_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'source_file_path', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'source_duration', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'clips', 'start_seconds', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'clips', 'end_seconds', 'REAL NOT NULL DEFAULT 30');
  ensureColumn(db, 'clips', 'transcript_text', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'caption_style', "TEXT NOT NULL DEFAULT 'bold-bottom'");
  ensureColumn(db, 'clips', 'captions_enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'clips', 'output_file_path', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'adapter_mode', "TEXT NOT NULL DEFAULT 'mock'");
  ensureColumn(db, 'clips', 'export_notes', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'clips', 'updated_at', "TEXT NOT NULL DEFAULT ''");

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

export function listCampaigns(): Campaign[] {
  const db = getDb();

  const campaignRows = db
    .prepare('SELECT * FROM campaigns ORDER BY deadline ASC, created_at DESC')
    .all() as unknown as RawCampaignRow[];

  const ruleRows = db
    .prepare('SELECT * FROM campaign_rules ORDER BY sort_order ASC, id ASC')
    .all() as unknown as RawRuleRow[];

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
      status: row.status,
      rules: rulesByCampaign.get(row.id) ?? [],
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
  if (!link || !isValidHttpUrl(link)) {
    return { ok: false, error: 'Campaign link must be a valid http:// or https:// URL.' };
  }

  const sourceFootageLink = typeof p.sourceFootageLink === 'string' ? p.sourceFootageLink.trim() : '';
  if (sourceFootageLink && !isValidHttpUrl(sourceFootageLink)) {
    return { ok: false, error: 'Source footage link must be a valid http:// or https:// URL.' };
  }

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
      status,
      rules,
    },
  };
}

export function createCampaign(input: CampaignInput): Campaign {
  const db = getDb();
  const id = `cmp_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();

  const insertCampaign = db.prepare(`
    INSERT INTO campaigns (
      id, name, link, pay_per_1k_views, budget, allowed_platforms,
      deadline, source_footage_link, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertRule = db.prepare(`
    INSERT INTO campaign_rules (id, campaign_id, rule_text, is_required, sort_order)
    VALUES (?, ?, ?, ?, ?)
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

  const updateStmt = db.prepare(`
    UPDATE campaigns
    SET name = ?,
        link = ?,
        pay_per_1k_views = ?,
        budget = ?,
        allowed_platforms = ?,
        deadline = ?,
        source_footage_link = ?,
        status = ?,
        updated_at = ?
    WHERE id = ?
  `);

  const deleteRulesStmt = db.prepare('DELETE FROM campaign_rules WHERE campaign_id = ?');
  const insertRuleStmt = db.prepare(`
    INSERT INTO campaign_rules (id, campaign_id, rule_text, is_required, sort_order)
    VALUES (?, ?, ?, ?, ?)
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
      input.status,
      now,
      id
    );

    deleteRulesStmt.run(id);
    input.rules.forEach((rule, index) => {
      const ruleId = rule.id && rule.id.startsWith('rule_') ? rule.id : `rule_${crypto.randomUUID().slice(0, 10)}`;
      insertRuleStmt.run(
        ruleId,
        id,
        rule.ruleText,
        rule.isRequired ? 1 : 0,
        index
      );
    });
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
  duration_seconds: number;
  width: number;
  height: number;
  fps: number;
  transcript_json: string;
  transcribed_device: string;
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
  return {
    id: row.id,
    campaignId: row.campaign_id,
    fileName: row.file_name,
    filePath: row.file_path,
    durationSeconds: Number(row.duration_seconds),
    width: Number(row.width),
    height: Number(row.height),
    fps: Number(row.fps),
    segments,
    transcribedDevice: row.transcribed_device,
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
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  adapterMode: 'mock' | 'local';
}): SourceVideo {
  const db = getDb();
  const id = `vid_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO source_videos (
      id, campaign_id, file_name, file_path, duration_seconds, width, height, fps,
      transcript_json, transcribed_device, adapter_mode, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', '', ?, ?)
  `).run(
    id,
    input.campaignId,
    input.fileName,
    input.filePath,
    input.durationSeconds,
    input.width,
    input.height,
    input.fps,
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
  adapterMode: 'mock' | 'local'
): SourceVideo | null {
  const db = getDb();
  const res = db
    .prepare(`
      UPDATE source_videos
      SET transcript_json = ?, transcribed_device = ?, adapter_mode = ?
      WHERE id = ?
    `)
    .run(JSON.stringify(segments), deviceUsed, adapterMode, id);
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
  source_duration: number;
  start_seconds: number;
  end_seconds: number;
  transcript_text: string;
  caption_style: CaptionStyle;
  captions_enabled: number;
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
    SELECT c.*, camp.name AS campaign_name
    FROM clips c
    JOIN campaigns camp ON camp.id = c.campaign_id
    ${campaignId ? 'WHERE c.campaign_id = ?' : ''}
    ORDER BY c.created_at DESC
  `;
  const rows = (
    campaignId
      ? db.prepare(baseQuery).all(campaignId)
      : db.prepare(baseQuery).all()
  ) as unknown as RawClipRow[];

  return rows.map((row) => ({
    id: row.id,
    campaignId: row.campaign_id,
    campaignName: row.campaign_name,
    sourceVideoId: row.source_video_id,
    title: row.title,
    status: row.status,
    sourceFileName: row.source_file_name,
    sourceFilePath: row.source_file_path,
    sourceDuration: Number(row.source_duration),
    startSeconds: Number(row.start_seconds),
    endSeconds: Number(row.end_seconds),
    transcriptText: row.transcript_text,
    captionStyle: (row.caption_style || 'bold-bottom') as CaptionStyle,
    captionsEnabled: row.captions_enabled === 1,
    outputFilePath: row.output_file_path,
    adapterMode: row.adapter_mode === 'local' ? 'local' : 'mock',
    exportNotes: row.export_notes,
    ruleChecklist: getChecklistForClip(db, row.id, row.campaign_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
  }));
}

export function getClipById(id: string): Clip | null {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT c.*, camp.name AS campaign_name
      FROM clips c
      JOIN campaigns camp ON camp.id = c.campaign_id
      WHERE c.id = ?
    `)
    .get(id) as unknown as RawClipRow | undefined;

  if (!row) return null;

  return {
    id: row.id,
    campaignId: row.campaign_id,
    campaignName: row.campaign_name,
    sourceVideoId: row.source_video_id,
    title: row.title,
    status: row.status,
    sourceFileName: row.source_file_name,
    sourceFilePath: row.source_file_path,
    sourceDuration: Number(row.source_duration),
    startSeconds: Number(row.start_seconds),
    endSeconds: Number(row.end_seconds),
    transcriptText: row.transcript_text,
    captionStyle: (row.caption_style || 'bold-bottom') as CaptionStyle,
    captionsEnabled: row.captions_enabled === 1,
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

  const id = `clip_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  const start = Math.max(0, Number(input.startSeconds) || 0);
  const end = Math.max(start + 1, Number(input.endSeconds) || start + 30);

  db.prepare(`
    INSERT INTO clips (
      id, campaign_id, source_video_id, title, status,
      source_file_name, source_file_path, source_duration,
      start_seconds, end_seconds, transcript_text,
      caption_style, captions_enabled, output_file_path,
      adapter_mode, export_notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?, ?, ?, ?, ?, ?, '', 'mock', '', ?, ?)
  `).run(
    id,
    input.campaignId,
    input.sourceVideoId ?? null,
    input.title.trim().slice(0, 140),
    input.sourceFileName.trim(),
    input.sourceFilePath.trim(),
    Math.max(0, Number(input.sourceDuration) || 0),
    Math.round(start * 100) / 100,
    Math.round(end * 100) / 100,
    input.transcriptText.trim(),
    input.captionStyle ?? 'bold-bottom',
    input.captionsEnabled === false ? 0 : 1,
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

  const db = getDb();
  const nextTitle = typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim().slice(0, 140) : existing.title;
  const nextStart = patch.startSeconds !== undefined ? Math.max(0, Number(patch.startSeconds) || 0) : existing.startSeconds;
  const nextEnd =
    patch.endSeconds !== undefined
      ? Math.max(nextStart + 0.5, Number(patch.endSeconds) || nextStart + 1)
      : Math.max(nextStart + 0.5, existing.endSeconds);
  const nextTranscript = patch.transcriptText !== undefined ? patch.transcriptText : existing.transcriptText;
  const nextStyle = patch.captionStyle ?? existing.captionStyle;
  const nextCaptionsEnabled = patch.captionsEnabled !== undefined ? patch.captionsEnabled : existing.captionsEnabled;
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
