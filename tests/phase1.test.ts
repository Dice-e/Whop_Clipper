import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import type { Campaign, Clip, ExportManifest, TranscriptWordTiming } from '../src/types/clipper.ts';

const execFileAsync = promisify(execFile);

let cachedFfmpegAvailable: boolean | null = null;
async function hasFfmpeg(): Promise<boolean> {
  if (cachedFfmpegAvailable !== null) return cachedFfmpegAvailable;
  try {
    await execFileAsync('ffmpeg', ['-version']);
    cachedFfmpegAvailable = true;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'whop-clipper-phase1-'));
const TEST_DATA_DIR = path.join(TEST_ROOT, 'data');
const TEST_OUT_DIR = path.join(TEST_ROOT, 'exports');
fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
fs.mkdirSync(TEST_OUT_DIR, { recursive: true });

process.env.WHOP_CLIPPER_DATA_DIR = TEST_DATA_DIR;

const {
  closeDb,
  createCampaign,
  createClip,
  listClips,
  markClipExported,
  updateClip,
} = await import('../server/db.ts');
const { updateLocalSettings } = await import('../server/settings.ts');
const {
  buildSrt,
  buildStyledAss,
  chunkWords,
  escapeAssText,
  getAssStyleDefinition,
  LocalCliMediaProcessorAdapter,
  resolveBundledFontsDir,
  splitCaptionWordsIntoBalancedLines,
} = await import('../server/media/localCliAdapter.ts');
const {
  buildExportBaseName,
  campaignRequiresLogoOverlay,
  getRequiredLogoOverlayPath,
} = await import('../server/media/naming.ts');

async function analyzeLoudness(ffmpegPath: string, filePath: string): Promise<{ inputI: number; inputTp: number }> {
  const { stderr } = await execFileAsync(
    ffmpegPath,
    ['-hide_banner', '-i', filePath, '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'],
    { maxBuffer: 10 * 1024 * 1024 }
  );
  const jsonStart = stderr.lastIndexOf('{');
  const jsonEnd = stderr.lastIndexOf('}');
  assert.ok(jsonStart >= 0 && jsonEnd > jsonStart, `loudnorm JSON missing in stderr: ${stderr}`);
  const parsed = JSON.parse(stderr.slice(jsonStart, jsonEnd + 1)) as {
    input_i: string;
    input_tp: string;
  };
  return {
    inputI: Number(parsed.input_i),
    inputTp: Number(parsed.input_tp),
  };
}

async function probeStreams(ffprobePath: string, filePath: string): Promise<{
  width: number;
  height: number;
  pixFmt: string;
  fps: number;
  videoDuration: number;
  audioCodec: string | null;
  sampleRate: number | null;
  channels: number | null;
  audioDuration: number | null;
}> {
  const { stdout } = await execFileAsync(ffprobePath, [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_type,codec_name,width,height,pix_fmt,r_frame_rate,sample_rate,channels,duration',
    '-show_entries',
    'format=duration',
    '-of',
    'json',
    filePath,
  ]);
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      pix_fmt?: string;
      r_frame_rate?: string;
      sample_rate?: string;
      channels?: number;
      duration?: string;
    }>;
    format?: { duration?: string };
  };
  const v = parsed.streams?.find((s) => s.codec_type === 'video');
  const a = parsed.streams?.find((s) => s.codec_type === 'audio');
  const [nStr, dStr] = (v?.r_frame_rate || '30/1').split('/');
  const fps = Number(dStr) ? Number(nStr) / Number(dStr) : 30;
  return {
    width: Number(v?.width || 0),
    height: Number(v?.height || 0),
    pixFmt: v?.pix_fmt || '',
    fps,
    videoDuration: Number(v?.duration || parsed.format?.duration || 0),
    audioCodec: a?.codec_name ?? null,
    sampleRate: a?.sample_rate ? Number(a.sample_rate) : null,
    channels: a?.channels ? Number(a.channels) : null,
    audioDuration: a?.duration ? Number(a.duration) : null,
  };
}

async function measureFrameWhiteTextMetrics(
  ffmpegPath: string,
  videoPath: string,
  timestampSeconds: number,
  outPngPath?: string
): Promise<{
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  lineHeightsPx: number[];
  pixelCount: number;
}> {
  if (outPngPath) {
    await execFileAsync(ffmpegPath, [
      '-y',
      '-ss',
      String(timestampSeconds),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      outPngPath,
    ]);
  }
  const { stdout } = await execFileAsync(
    ffmpegPath,
    [
      '-ss',
      String(timestampSeconds),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 12 * 1024 * 1024 }
  );

  const width = 1080;
  const height = 1920;
  assert.equal(stdout.length, width * height * 3, 'Expected 1080x1920 rgb24 frame');

  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  let pixelCount = 0;
  const rowHasWhite = new Array<boolean>(height).fill(false);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const r = stdout[idx];
      const g = stdout[idx + 1];
      const b = stdout[idx + 2];
      if (r >= 235 && g >= 235 && b >= 235) {
        pixelCount += 1;
        rowHasWhite[y] = true;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const lineHeightsPx: number[] = [];
  let inBand = false;
  let bandStart = 0;
  for (let y = 0; y < height; y++) {
    if (rowHasWhite[y] && !inBand) {
      inBand = true;
      bandStart = y;
    } else if (!rowHasWhite[y] && inBand) {
      inBand = false;
      const h = y - bandStart;
      if (h >= 12) lineHeightsPx.push(h);
    }
  }
  if (inBand) {
    const h = height - bandStart;
    if (h >= 12) lineHeightsPx.push(h);
  }

  return {
    minX,
    maxX,
    minY,
    maxY,
    lineHeightsPx,
    pixelCount,
  };
}

async function createSyntheticClip(
  ffmpegPath: string,
  targetPath: string,
  opts: { volumeDb?: string; noAudio?: boolean; withSilenceGap?: boolean; durationSec?: number }
): Promise<void> {
  const d = opts.durationSec ?? (opts.withSilenceGap ? 6.0 : 4.5);
  const args = ['-y', '-f', 'lavfi', '-i', `color=c=#102030:s=1920x1080:d=${d}:r=30`];
  if (!opts.noAudio) {
    if (opts.withSilenceGap) {
      args.push(
        '-f',
        'lavfi',
        '-i',
        `aevalsrc=0.15*sin(2*PI*440*t)*not(between(t\\,1.5\\,2.9)):c=stereo:s=48000:d=${d}`
      );
    } else {
      args.push('-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${d}`);
      if (opts.volumeDb) {
        args.push('-af', `volume=${opts.volumeDb}`);
      }
    }
  }

  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p');
  if (!opts.noAudio) {
    args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000');
  }
  args.push('-shortest', targetPath);
  await execFileAsync(ffmpegPath, args, { maxBuffer: 10 * 1024 * 1024 });
}

describe('Phase 1: Clean Edit preset, loudness normalization, ASS captions, sidecars', () => {
  before(() => {
    updateLocalSettings({
      ffmpegPath: 'ffmpeg',
      outputDir: TEST_OUT_DIR,
    });
  });

  after(() => {
    closeDb();
    fs.rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  test('1.3 Readability chunking, orphan merging, line balancing, timing, and ASS escaping', () => {
    const words: TranscriptWordTiming[] = [
      { word: 'Watch', start: 0.1, end: 0.35 },
      { word: 'this', start: 0.38, end: 0.6 },
      { word: 'shot.', start: 0.65, end: 0.95 },
      // Sentence break with short pause <=0.85s: previous ends at next start (1.15)
      { word: 'Honestly,', start: 1.15, end: 1.45 },
      { word: 'the', start: 1.48, end: 1.6 },
      { word: 'angle', start: 1.62, end: 1.85 },
      // Comma with >=3 words triggers comma break; remaining 3 words stay separate (>=3 words)
      { word: 'here,', start: 1.88, end: 2.05 },
      { word: 'looks', start: 2.08, end: 2.25 },
      { word: 'completely', start: 2.28, end: 2.45 },
      { word: 'unreal!', start: 2.47, end: 2.7 },
      // Pause > 0.85s -> previous ends 0.45s after last word (3.15)
      { word: '{Boom}', start: 4.1, end: 4.5 },
    ];

    const chunks = chunkWords(words, 6);
    assert.equal(chunks.length, 4, `Expected 4 chunks, got ${chunks.length}`);
    assert.deepEqual(
      chunks[0].words.map((w) => w.word),
      ['Watch', 'this', 'shot.']
    );
    assert.equal(chunks[0].end, 1.15, 'Small pause <=0.85s must hold subtitle until next start');

    assert.deepEqual(
      chunks[1].words.map((w) => w.word),
      ['Honestly,', 'the', 'angle', 'here,']
    );
    assert.deepEqual(
      chunks[2].words.map((w) => w.word),
      ['looks', 'completely', 'unreal!']
    );
    assert.equal(
      Number(chunks[2].end.toFixed(2)),
      3.15,
      'Pause >0.85s must hide subtitle 0.45s after last word'
    );

    // Orphan merging must enforce BOTH max 6 words AND <= 36 characters (Fix #14)
    const orphanWords: TranscriptWordTiming[] = [
      { word: 'Never', start: 0.0, end: 0.25 },
      { word: 'ever', start: 0.28, end: 0.5 },
      { word: 'miss', start: 0.52, end: 0.72 },
      { word: 'this', start: 0.74, end: 0.92 },
      { word: 'one', start: 0.94, end: 1.1 },
      { word: 'easy', start: 1.12, end: 1.32 },
      { word: 'shot', start: 1.35, end: 1.55 },
    ];
    const orphanChunks = chunkWords(orphanWords, 6);
    assert.equal(orphanChunks.length, 2, '7th word must NOT merge past max 6 words');
    assert.deepEqual(orphanChunks[1].words.map((w) => w.word), ['shot']);

    // Respect <= 36 char limit during orphan merge even when combined word count <= 6
    const charBoundWords: TranscriptWordTiming[] = [
      { word: 'Extraordinary', start: 0.0, end: 0.4 },
      { word: 'circumstances', start: 0.45, end: 0.85 },
      { word: 'today', start: 0.9, end: 1.2 },
      { word: 'persistently', start: 1.25, end: 1.7 },
    ];
    const charChunks = chunkWords(charBoundWords, 6);
    assert.equal(charChunks.length, 2, 'Trailing word pushing length > 36 chars must stay its own caption');

    // Short orphan <= 6 words and <= 36 chars still merges cleanly
    const validMergeWords: TranscriptWordTiming[] = [
      { word: 'Wait', start: 0.0, end: 0.25 },
      { word: 'for', start: 0.28, end: 0.45 },
      { word: 'the', start: 0.48, end: 0.65 },
      { word: 'real', start: 0.68, end: 0.88 },
      { word: 'shot', start: 0.9, end: 1.1 },
    ];
    const validMergedChunks = chunkWords(validMergeWords, 6);
    assert.equal(validMergedChunks.length, 1);

    // Balanced <=2 lines
    const lines = splitCaptionWordsIntoBalancedLines(orphanChunks[0].words);
    assert.equal(lines.length, 2);

    // ASS override injection escaping
    assert.equal(escapeAssText('Hello {\\pos(0,0)} \\world\nnext'), 'Hello (\\\\pos(0,0)) \\\\world next');

    // ASS generation & SRT sidecar generation
    const ass = buildStyledAss(words, 'bold-bottom');
    assert.ok(ass.includes('PlayResX: 1080'));
    assert.ok(ass.includes('PlayResY: 1920'));
    assert.ok(ass.includes('Style: BoldBottom,Poppins ExtraBold,132,'));
    assert.ok(!ass.includes('{\\pos'), 'Escaped curly braces must block ASS override injection');

    const srt = buildSrt(words);
    assert.ok(srt.includes('1\n00:00:00,100 --> 00:00:01,150\nWatch this shot.'));
  });

  test('1.3 Bundled font & PlayRes 1080x1920 style table values', () => {
    const fontInfo = resolveBundledFontsDir();
    assert.equal(fontInfo.usingBundledFont, true, 'Bundled Poppins-ExtraBold.ttf should resolve');
    assert.equal(fontInfo.fontFamily, 'Poppins ExtraBold');
    assert.ok(fontInfo.dir && fs.existsSync(path.join(fontInfo.dir, 'OFL.txt')), 'OFL.txt must sit beside font');

    const boldBottom = getAssStyleDefinition('bold-bottom').line;
    const wordHighlight = getAssStyleDefinition('word-highlight').line;
    const centerHighlight = getAssStyleDefinition('center-highlight').line;
    const minimalClean = getAssStyleDefinition('minimal-clean').line;

    assert.ok(boldBottom.includes(',132,') && boldBottom.includes(',1,8,2,2,50,50,300,1'));
    assert.ok(
      wordHighlight.includes(',118,&H0000FFFF,&H00FFFFFF,') &&
        wordHighlight.includes(',1,8,2,2,50,50,300,1')
    );
    assert.ok(
      centerHighlight.includes(',120,&H00FFFFFF,&H00FFFFFF,&H90000000,&H90000000,') &&
        centerHighlight.includes(',3,8,2,5,60,60,0,1')
    );
    assert.ok(minimalClean.includes(',96,') && minimalClean.includes(',1,5,1,2,60,60,260,1'));

    const whAss = buildStyledAss(
      [
        { word: 'One', start: 0.0, end: 0.4 },
        { word: 'two', start: 0.45, end: 0.9 },
      ],
      'word-highlight'
    );
    assert.ok(whAss.includes('{\\kf'));
  });

  test('1.1 & 1.5 Clean Edit defaults, rule-gated logo overlay, and collision-safe NN_ export naming', () => {
    const campaignNoLogo = createCampaign({
      name: 'Clean Sports Campaign',
      link: 'https://whop.com/clean-sports',
      payPer1kViews: 1.5,
      budget: 5000,
      allowedPlatforms: ['TikTok'],
      deadline: '2027-01-31',
      sourceFootageLink: '',
      status: 'active',
      rules: [{ ruleText: 'Include burned captions', isRequired: true }],
      materials: [{ materialType: 'asset', fileName: 'brand_logo.png', filePath: '/tmp/brand_logo.png' }],
    });
    assert.equal(campaignRequiresLogoOverlay(campaignNoLogo), false);
    assert.equal(getRequiredLogoOverlayPath(campaignNoLogo), '');

    const campaignWithLogoRule: Campaign = {
      ...campaignNoLogo,
      rules: [{ id: 'r1', campaignId: campaignNoLogo.id, sortOrder: 0, ruleText: 'Add our corner logo watermark on top right', isRequired: true }],
    };
    assert.equal(campaignRequiresLogoOverlay(campaignWithLogoRule), true);
    assert.equal(getRequiredLogoOverlayPath(campaignWithLogoRule), '/tmp/brand_logo.png');

    // New clip defaults to Clean Edit
    const c1 = createClip({
      campaignId: campaignNoLogo.id,
      title: 'The Sandworm Hunts You',
      sourceFileName: 'vod.mp4',
      sourceFilePath: '',
      sourceDuration: 60,
      startSeconds: 0,
      endSeconds: 10,
      transcriptText: 'Watch out here.',
      captionStyle: 'bold-bottom',
      captionsEnabled: true,
      cropFocus: 'center',
      trimSilence: false,
    });
    assert.equal(c1.loudnessNormalize, true);
    assert.equal(c1.trimSilence, false);
    assert.equal(c1.zoomMode, 'none');
    assert.equal(c1.layoutMode, 'single');
    assert.equal(c1.hookText, '');

    // Preserving saved legacy settings on existing clip
    const legacy = updateClip(c1.id, {
      captionStyle: 'word-highlight',
      trimSilence: true,
      loudnessNormalize: false,
    });
    assert.equal(legacy?.captionStyle, 'word-highlight');
    assert.equal(legacy?.trimSilence, true);
    assert.equal(legacy?.loudnessNormalize, false);

    // Naming: 01_the_sandworm_hunts_you and collision suffix for another clip with same title
    const c2 = createClip({
      campaignId: campaignNoLogo.id,
      title: 'The Sandworm Hunts You',
      sourceFileName: 'vod.mp4',
      sourceFilePath: '',
      sourceDuration: 60,
      startSeconds: 10,
      endSeconds: 20,
      transcriptText: 'Second take.',
      captionStyle: 'bold-bottom',
      captionsEnabled: true,
      cropFocus: 'center',
      trimSilence: false,
    });
    const campaignClips = listClips(campaignNoLogo.id);
    const stem1 = buildExportBaseName(c1, campaignClips, campaignClips, TEST_OUT_DIR);
    assert.equal(stem1, '01_the_sandworm_hunts_you');

    fs.writeFileSync(path.join(TEST_OUT_DIR, `${stem1}.mp4`), 'dummy');
    const c1SameOrder = markClipExported(
      c1.id,
      path.join(TEST_OUT_DIR, `${stem1}.mp4`),
      'local',
      'exported'
    ) as Clip;
    const allUpdated = listClips(campaignNoLogo.id);
    assert.equal(
      buildExportBaseName(c1SameOrder, allUpdated, allUpdated, TEST_OUT_DIR),
      '01_the_sandworm_hunts_you',
      'Re-exporting the same clip must overwrite its own stem cleanly'
    );
    const stem2 = buildExportBaseName(c2, allUpdated, allUpdated, TEST_OUT_DIR);
    assert.equal(stem2, '02_the_sandworm_hunts_you');

    // Fix #13: Orphan .srt or .export.json without an .mp4 must trigger collision suffix
    const orphanSrt = path.join(TEST_OUT_DIR, `${stem2}.srt`);
    fs.writeFileSync(orphanSrt, '1\n00:00:00,000 --> 00:00:01,000\nOrphan\n');
    assert.equal(
      buildExportBaseName(c2, allUpdated, allUpdated, TEST_OUT_DIR),
      '02_the_sandworm_hunts_you_2',
      'Existing orphan .srt must prevent overwriting the same stem'
    );
    fs.unlinkSync(orphanSrt);

    const orphanManifest = path.join(TEST_OUT_DIR, `${stem2}.export.json`);
    fs.writeFileSync(orphanManifest, '{}');
    assert.equal(
      buildExportBaseName(c2, allUpdated, allUpdated, TEST_OUT_DIR),
      '02_the_sandworm_hunts_you_2',
      'Existing orphan .export.json must prevent overwriting the same stem'
    );
    fs.unlinkSync(orphanManifest);

    fs.unlinkSync(path.join(TEST_OUT_DIR, `${stem1}.mp4`));
  });

  test('1.2, 1.3 & 1.4 Real FFmpeg exports: loudness -14 LUFS across quiet/normal/loud/trim/slowmo, video-only, sidecars & frame caption geometry', async (t) => {
    if (!(await hasFfmpeg())) {
      t.skip('ffmpeg not found on PATH — skipping FFmpeg integration test');
      return;
    }
    const adapter = new LocalCliMediaProcessorAdapter();
    const sourcesDir = path.join(TEST_ROOT, 'sources');
    fs.mkdirSync(sourcesDir, { recursive: true });

    const quietSrc = path.join(sourcesDir, 'quiet.mp4');
    const normalSrc = path.join(sourcesDir, 'normal.mp4');
    const loudSrc = path.join(sourcesDir, 'loud.mp4');
    const silentGapSrc = path.join(sourcesDir, 'gap.mp4');
    const videoOnlySrc = path.join(sourcesDir, 'video_only.mp4');

    await Promise.all([
      createSyntheticClip('ffmpeg', quietSrc, { volumeDb: '-30dB' }),
      createSyntheticClip('ffmpeg', normalSrc, { volumeDb: '-18dB' }),
      createSyntheticClip('ffmpeg', loudSrc, { volumeDb: '-3dB' }),
      createSyntheticClip('ffmpeg', silentGapSrc, { withSilenceGap: true }),
      createSyntheticClip('ffmpeg', videoOnlySrc, { noAudio: true }),
    ]);

    const sampleTranscript = 'WAIT FOR THE HUGE PLAY AT THE FINISH LINE!';
    const sampleWords: TranscriptWordTiming[] = [
      { word: 'WAIT', start: 0.2, end: 0.5 },
      { word: 'FOR', start: 0.52, end: 0.8 },
      { word: 'THE', start: 0.82, end: 1.0 },
      { word: 'HUGE', start: 1.02, end: 1.45 },
      { word: 'PLAY', start: 1.5, end: 1.9 },
      { word: 'AT', start: 2.2, end: 2.4 },
      { word: 'THE', start: 2.45, end: 2.7 },
      { word: 'FINISH', start: 2.75, end: 3.1 },
      { word: 'LINE!', start: 3.15, end: 3.7 },
    ];

    const scenarios: Array<{
      label: string;
      inputPath: string;
      outputFileName: string;
      captionStyle: 'bold-bottom' | 'center-highlight' | 'word-highlight';
      trimSilence: boolean;
      loudnessNormalize: boolean;
      keyMomentStart?: number | null;
      keyMomentEnd?: number | null;
      keyMomentSlowMo?: 1 | 0.75 | 0.5;
      noAudio?: boolean;
    }> = [
      {
        label: 'quiet',
        inputPath: quietSrc,
        outputFileName: '01_quiet_test.mp4',
        captionStyle: 'bold-bottom',
        trimSilence: false,
        loudnessNormalize: true,
      },
      {
        label: 'normal',
        inputPath: normalSrc,
        outputFileName: '02_normal_test.mp4',
        captionStyle: 'bold-bottom',
        trimSilence: false,
        loudnessNormalize: true,
      },
      {
        label: 'loud',
        inputPath: loudSrc,
        outputFileName: '03_loud_test.mp4',
        captionStyle: 'center-highlight',
        trimSilence: false,
        loudnessNormalize: true,
      },
      {
        label: 'word-hl',
        inputPath: normalSrc,
        outputFileName: '08_wordhl_test.mp4',
        captionStyle: 'word-highlight',
        trimSilence: false,
        loudnessNormalize: true,
      },
      {
        label: 'silence-trim',
        inputPath: silentGapSrc,
        outputFileName: '04_trim_test.mp4',
        captionStyle: 'bold-bottom',
        trimSilence: true,
        loudnessNormalize: true,
      },
      {
        label: 'slowmo',
        inputPath: normalSrc,
        outputFileName: '05_slowmo_test.mp4',
        captionStyle: 'bold-bottom',
        trimSilence: false,
        loudnessNormalize: true,
        keyMomentStart: 1.0,
        keyMomentEnd: 2.5,
        keyMomentSlowMo: 0.75,
      },
      {
        label: 'norm-off',
        inputPath: quietSrc,
        outputFileName: '06_norm_off_test.mp4',
        captionStyle: 'bold-bottom',
        trimSilence: false,
        loudnessNormalize: false,
      },
      {
        label: 'video-only',
        inputPath: videoOnlySrc,
        outputFileName: '07_video_only_test.mp4',
        captionStyle: 'bold-bottom',
        trimSilence: false,
        loudnessNormalize: true,
        noAudio: true,
      },
    ];

    const dumpDir = process.env.WHOP_CLIPPER_DUMP_FRAMES_DIR;
    if (dumpDir) fs.mkdirSync(dumpDir, { recursive: true });

    const telemetrySummary: string[] = [];

    for (const sc of scenarios) {
      const result = await adapter.exportVerticalClip({
        inputPath: sc.inputPath,
        outputFileName: sc.outputFileName,
        startSeconds: 0,
        endSeconds: sc.label === 'silence-trim' ? 5.8 : 4.2,
        captionsEnabled: true,
        captionStyle: sc.captionStyle,
        transcriptText: sampleTranscript,
        words: sampleWords,
        cropFocus: 'center',
        trimSilence: sc.trimSilence,
        zoomMode: 'none',
        layoutMode: 'single',
        loudnessNormalize: sc.loudnessNormalize,
        keyMomentStart: sc.keyMomentStart ?? null,
        keyMomentEnd: sc.keyMomentEnd ?? null,
        keyMomentSlowMo: sc.keyMomentSlowMo ?? 1,
      });

      assert.ok(fs.existsSync(result.outputPath), `${sc.label} MP4 missing`);
      assert.ok(result.srtPath && fs.existsSync(result.srtPath), `${sc.label} .srt sidecar missing`);
      assert.ok(
        result.manifestPath && fs.existsSync(result.manifestPath),
        `${sc.label} .export.json manifest missing`
      );

      const manifest = JSON.parse(fs.readFileSync(result.manifestPath!, 'utf8')) as ExportManifest;
      assert.equal(manifest.resolution, '1080x1920');
      assert.equal(manifest.loudnessNormalization.enabled, sc.loudnessNormalize);

      const info = await probeStreams('ffprobe', result.outputPath);
      assert.equal(info.width, 1080, `${sc.label} width`);
      assert.equal(info.height, 1920, `${sc.label} height`);
      assert.equal(info.pixFmt, 'yuv420p', `${sc.label} pix_fmt`);
      assert.equal(manifest.fps, Math.round(info.fps * 100) / 100, `${sc.label} manifest.fps must match encoded output fps`);
      assert.equal(manifest.captionFont, 'Poppins ExtraBold');
      assert.equal(manifest.usedFallbackFont, false);
      assert.equal(typeof manifest.firstSpeechOffsetSeconds, 'number');

      if (sc.noAudio) {
        assert.equal(info.audioCodec, null, 'Video-only export must have no audio stream');
        assert.ok(
          result.notes.includes('no audio stream (video-only)'),
          `Video-only notes must mention no audio stream: ${result.notes}`
        );
        assert.equal(manifest.loudnessNormalization.applied, false);
        assert.equal(manifest.encoder.audioCodec, null);
        assert.ok(
          manifest.exportWarnings?.some((w) => w.includes('No decodable audio stream')),
          `Video-only manifest must include exportWarnings: ${JSON.stringify(manifest.exportWarnings)}`
        );
        telemetrySummary.push(`${sc.label}: ${info.width}x${info.height} v=${info.videoDuration.toFixed(3)}s video-only`);
      } else {
        assert.equal(info.audioCodec, 'aac', `${sc.label} audioCodec`);
        assert.equal(info.sampleRate, 48000, `${sc.label} sampleRate`);
        assert.equal(info.channels, 2, `${sc.label} channels`);
        assert.ok(info.audioDuration !== null, `${sc.label} audioDuration`);
        const framePeriod = 1 / (info.fps || 30);
        const avDelta = Math.abs(info.videoDuration - (info.audioDuration || 0));
        assert.ok(
          avDelta <= framePeriod + 0.015,
          `${sc.label} A/V duration diff ${avDelta.toFixed(4)}s exceeded 1 frame (${framePeriod.toFixed(4)}s)`
        );

        const loud = await analyzeLoudness('ffmpeg', result.outputPath);
        if (sc.loudnessNormalize) {
          assert.ok(
            loud.inputI >= -15.5 && loud.inputI <= -12.5,
            `${sc.label} integrated loudness ${loud.inputI} LUFS outside [-15.5, -12.5]`
          );
          assert.ok(
            loud.inputTp <= -1.0,
            `${sc.label} true peak ${loud.inputTp} dBTP exceeded -1.0 dBTP`
          );
          assert.equal(manifest.loudnessNormalization.applied, true);
        } else {
          assert.ok(
            loud.inputI < -20,
            `${sc.label} loudness normalization was disabled so quiet clip should remain below -20 LUFS (got ${loud.inputI})`
          );
          assert.equal(manifest.loudnessNormalization.applied, false);
        }
        telemetrySummary.push(
          `${sc.label}: ${info.width}x${info.height} ${loud.inputI.toFixed(2)} LUFS tp=${loud.inputTp.toFixed(2)} dBTP avDiff=${(avDelta * 1000).toFixed(1)}ms`
        );
      }

      if (sc.label === 'normal' || sc.label === 'loud' || sc.label === 'word-hl') {
        const pngOut = dumpDir ? path.join(dumpDir, `${sc.label}_frame.png`) : undefined;
        const frameMetrics = await measureFrameWhiteTextMetrics('ffmpeg', result.outputPath, 1.15, pngOut);
        assert.ok(frameMetrics.pixelCount > 400, `${sc.label} subtitle should render visible white pixels`);
        assert.ok(
          frameMetrics.minX >= 40 && frameMetrics.maxX <= 1040,
          `${sc.label} subtitle clipped horizontally: [${frameMetrics.minX}, ${frameMetrics.maxX}]`
        );
        if (sc.label === 'normal') {
          assert.ok(
            frameMetrics.maxY <= 1920 - 260,
            `Bold Bottom subtitle sat inside bottom 260px safe zone (maxY=${frameMetrics.maxY})`
          );
          assert.ok(
            frameMetrics.lineHeightsPx.length >= 1 &&
              frameMetrics.lineHeightsPx.every((h) => h >= 48 && h <= 70),
            `Bold Bottom per-line cap height ${JSON.stringify(frameMetrics.lineHeightsPx)} outside expected ~50-65px range`
          );
          telemetrySummary.push(
            `normal_frame: lineHeights=${JSON.stringify(frameMetrics.lineHeightsPx)} x=[${frameMetrics.minX},${frameMetrics.maxX}] y=[${frameMetrics.minY},${frameMetrics.maxY}] bottomClearance=${1920 - frameMetrics.maxY}px`
          );
        }
      }
    }

    // Fix #13 & Cleanup #6: Atomic MP4 + .srt + .export.json cleanup on failure (no leftover temp files)
    const dirCollisionPath = path.join(TEST_OUT_DIR, 'failing_atomic_test.mp4');
    fs.mkdirSync(dirCollisionPath, { recursive: true });
    await assert.rejects(
      () =>
        adapter.exportVerticalClip({
          inputPath: normalSrc,
          outputFileName: 'failing_atomic_test.mp4',
          startSeconds: 0,
          endSeconds: 4.0,
          captionsEnabled: true,
          captionStyle: 'bold-bottom',
          transcriptText: sampleTranscript,
          words: sampleWords,
          cropFocus: 'center',
          trimSilence: false,
          zoomMode: 'none',
          layoutMode: 'single',
          loudnessNormalize: true,
          hookText: 'Failure hook',
        }),
      /./
    );
    assert.equal(
      fs.existsSync(path.join(TEST_OUT_DIR, 'failing_atomic_test.srt')),
      false,
      'Failed FFmpeg export must never leave an orphan .srt file'
    );
    assert.equal(
      fs.existsSync(path.join(TEST_OUT_DIR, 'failing_atomic_test.export.json')),
      false,
      'Failed FFmpeg export must never leave an orphan .export.json file'
    );
    const remainingFailTemps = fs
      .readdirSync(TEST_OUT_DIR)
      .filter((name) => name.startsWith('failing_atomic_test.') && name !== 'failing_atomic_test.mp4');
    assert.deepEqual(
      remainingFailTemps,
      [],
      `Failed export left temporary files behind: ${JSON.stringify(remainingFailTemps)}`
    );
    fs.rmSync(dirCollisionPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

    // Item 18: Stale/empty WHOP_CLIPPER_FONTS_DIR must fall through to bundled Poppins ExtraBold
    const emptyFontsDir = path.join(TEST_ROOT, 'empty_fonts_dir');
    fs.mkdirSync(emptyFontsDir, { recursive: true });
    const prevFontsDir = process.env.WHOP_CLIPPER_FONTS_DIR;
    const prevDisableBundled = process.env.WHOP_CLIPPER_DISABLE_BUNDLED_FONTS;
    process.env.WHOP_CLIPPER_FONTS_DIR = emptyFontsDir;
    delete process.env.WHOP_CLIPPER_DISABLE_BUNDLED_FONTS;
    try {
      const bundledStillWins = resolveBundledFontsDir();
      assert.equal(bundledStillWins.usingBundledFont, true, 'Empty WHOP_CLIPPER_FONTS_DIR must NOT suppress bundled Poppins ExtraBold');
      assert.equal(bundledStillWins.fontFamily, 'Poppins ExtraBold');

      // Now disable bundled fonts explicitly to test fallback + warning deduplication
      process.env.WHOP_CLIPPER_DISABLE_BUNDLED_FONTS = '1';
      const fallbackFontRes = resolveBundledFontsDir();
      assert.equal(fallbackFontRes.usingBundledFont, false);
      assert.equal(fallbackFontRes.fontFamily, 'Arial Bold');

      // Item 17: extreme cropFocusX (0.05) WITH hookText warns, while normal Clean Edit left/right (below) does not
      const mergedWarnExport = await adapter.exportVerticalClip({
        inputPath: videoOnlySrc,
        outputFileName: 'merged_warnings_fallback.mp4',
        startSeconds: 0,
        endSeconds: 4.0,
        captionsEnabled: true,
        captionStyle: 'bold-bottom',
        transcriptText: sampleTranscript,
        words: sampleWords,
        cropFocus: 'left',
        cropFocusX: 0.05,
        hookText: 'Watch closely',
        trimSilence: true,
        zoomMode: 'none',
        layoutMode: 'single',
        loudnessNormalize: true,
        overlayAssetPath: path.join(TEST_ROOT, 'missing_logo.png'),
      });
      const warnManifest = mergedWarnExport.manifest!;
      assert.equal(warnManifest.captionFont, 'Arial Bold');
      assert.equal(warnManifest.usedFallbackFont, true);
      const warns = warnManifest.exportWarnings ?? [];
      assert.equal(new Set(warns).size, warns.length, `Export warnings must be deduplicated: ${JSON.stringify(warns)}`);
      assert.ok(
        warns.some((w) => w.includes('Arial Bold fallback')),
        `Expected Arial Bold fallback warning, got ${JSON.stringify(warns)}`
      );
      assert.ok(
        warns.some((w) => w.includes('Silence trimming requested')),
        `Expected silence trim warning, got ${JSON.stringify(warns)}`
      );
      assert.ok(
        warns.some((w) => w.includes('No decodable audio stream')),
        `Expected no audio stream warning, got ${JSON.stringify(warns)}`
      );
      assert.ok(
        warns.some((w) => w.includes('logo/watermark overlay asset was missing')),
        `Expected missing overlay warning, got ${JSON.stringify(warns)}`
      );
      assert.ok(
        warns.some((w) => w.includes('Extreme crop') && w.includes('active overlays/split-screen')),
        `Expected extreme crop-with-overlay warning, got ${JSON.stringify(warns)}`
      );

      // Item 19: Fallback font recorded even when captions are disabled but a hook banner is burned
      const hookOnlyFallbackExport = await adapter.exportVerticalClip({
        inputPath: normalSrc,
        outputFileName: 'hook_only_fallback_font.mp4',
        startSeconds: 0,
        endSeconds: 3.0,
        captionsEnabled: false,
        captionStyle: 'bold-bottom',
        transcriptText: '',
        cropFocus: 'center',
        cropFocusX: 0.5,
        trimSilence: false,
        hookText: 'Top Hook Uses Font',
        loudnessNormalize: true,
      });
      assert.equal(hookOnlyFallbackExport.manifest?.usedFallbackFont, true, 'Hook-only export must record usedFallbackFont=true');
      assert.ok(
        hookOnlyFallbackExport.manifest?.exportWarnings?.some((w) => w.includes('Arial Bold fallback')),
        `Expected Arial Bold fallback warning when captions are disabled with hookText, got ${JSON.stringify(hookOnlyFallbackExport.manifest?.exportWarnings)}`
      );
    } finally {
      if (prevFontsDir === undefined) {
        delete process.env.WHOP_CLIPPER_FONTS_DIR;
      } else {
        process.env.WHOP_CLIPPER_FONTS_DIR = prevFontsDir;
      }
      if (prevDisableBundled === undefined) {
        delete process.env.WHOP_CLIPPER_DISABLE_BUNDLED_FONTS;
      } else {
        process.env.WHOP_CLIPPER_DISABLE_BUNDLED_FONTS = prevDisableBundled;
      }
    }

    // Item 17: Normal clean left/right export produces ZERO crop-edge warning
    const cleanLeftExport = await adapter.exportVerticalClip({
      inputPath: normalSrc,
      outputFileName: 'clean_left_no_warn.mp4',
      startSeconds: 0,
      endSeconds: 3.0,
      captionsEnabled: true,
      captionStyle: 'bold-bottom',
      transcriptText: sampleTranscript,
      words: sampleWords,
      cropFocus: 'left',
      cropFocusX: 0,
      trimSilence: false,
      loudnessNormalize: true,
    });
    assert.equal(
      cleanLeftExport.manifest?.exportWarnings?.some((w) => w.toLowerCase().includes('crop')),
      false,
      `Normal left export must not emit crop-edge noise: ${JSON.stringify(cleanLeftExport.manifest?.exportWarnings)}`
    );

    // Item 8: Output probe failure sets exportedDurationSeconds=null plus warning (never copies planned)
    const probeFailExport = await adapter.exportVerticalClip({
      inputPath: normalSrc,
      outputFileName: 'probe_fail_null.mp4',
      startSeconds: 0,
      endSeconds: 3.0,
      captionsEnabled: true,
      captionStyle: 'bold-bottom',
      transcriptText: sampleTranscript,
      words: sampleWords,
      cropFocus: 'center',
      cropFocusX: 0.5,
      trimSilence: false,
      loudnessNormalize: true,
      _testHooks: { forceOutputProbeFailure: true },
    });
    assert.equal(probeFailExport.durationSeconds, null);
    assert.equal(probeFailExport.manifest?.exportedDurationSeconds, null);
    assert.equal(probeFailExport.manifest?.plannedDurationSeconds, 3);
    assert.ok(
      probeFailExport.manifest?.exportWarnings?.some((w) => w.includes('Could not probe exported MP4 duration')),
      `Expected probe failure warning, got ${JSON.stringify(probeFailExport.manifest?.exportWarnings)}`
    );

    // Item 9 & Silent-Audio Guard: Digital silence skips loudnorm cleanly (preventing NaN/Inf AAC crash on FFmpeg 7/8) -> applied=false + warning
    const silentAudioSrc = path.join(TEST_ROOT, 'silent_audio_src.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=#224466:s=1920x1080:d=3.0:r=30',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=3.0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      silentAudioSrc,
    ]);
    const silentLoudExport = await adapter.exportVerticalClip({
      inputPath: silentAudioSrc,
      outputFileName: 'silent_loudness_warn.mp4',
      startSeconds: 0,
      endSeconds: 2.5,
      captionsEnabled: false,
      captionStyle: 'bold-bottom',
      transcriptText: '',
      cropFocus: 'center',
      cropFocusX: 0.5,
      trimSilence: false,
      loudnessNormalize: true,
    });
    assert.equal(silentLoudExport.manifest?.loudnessNormalization?.applied, false);
    const silentStreams = await probeStreams('ffprobe', silentLoudExport.outputPath);
    assert.equal(silentStreams.audioCodec, 'aac', 'Silent export must still contain a valid AAC audio stream');
    assert.ok(
      silentLoudExport.manifest?.exportWarnings?.some((w) =>
        w.includes('Audio is silent or near-silent; loudness normalization skipped.')
      ),
      `Expected silent skip warning on digital silence track, got ${JSON.stringify(silentLoudExport.manifest?.exportWarnings)}`
    );

    // Near-silent boundary test below -60 LUFS (-68 dBFS tone) -> skips loudnorm + emits warning
    const belowThresholdSrc = path.join(TEST_ROOT, 'below_threshold_68dbfs.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=#224466:s=1920x1080:d=3.0:r=30',
      '-f', 'lavfi', '-i', 'aevalsrc=0.000398*sin(2*PI*440*t):s=48000:c=stereo:d=3.0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      belowThresholdSrc,
    ]);
    const belowThresholdExport = await adapter.exportVerticalClip({
      inputPath: belowThresholdSrc,
      outputFileName: 'below_threshold_loudnorm.mp4',
      startSeconds: 0,
      endSeconds: 2.5,
      captionsEnabled: false,
      captionStyle: 'bold-bottom',
      transcriptText: '',
      cropFocus: 'center',
      cropFocusX: 0.5,
      trimSilence: false,
      loudnessNormalize: true,
    });
    assert.equal(belowThresholdExport.manifest?.loudnessNormalization?.applied, false);
    assert.ok(
      belowThresholdExport.manifest?.exportWarnings?.some((w) =>
        w.includes('Audio is silent or near-silent; loudness normalization skipped.')
      ),
      `Expected silent skip warning for -68 dBFS source, got ${JSON.stringify(belowThresholdExport.manifest?.exportWarnings)}`
    );

    // Near-silent boundary test above -60 LUFS (-52 dBFS tone) -> applies loudnorm to ~-14 LUFS
    const aboveThresholdSrc = path.join(TEST_ROOT, 'above_threshold_52dbfs.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=#224466:s=1920x1080:d=3.0:r=30',
      '-f', 'lavfi', '-i', 'aevalsrc=0.00251*sin(2*PI*440*t):s=48000:c=stereo:d=3.0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      aboveThresholdSrc,
    ]);
    const aboveThresholdExport = await adapter.exportVerticalClip({
      inputPath: aboveThresholdSrc,
      outputFileName: 'above_threshold_loudnorm.mp4',
      startSeconds: 0,
      endSeconds: 2.5,
      captionsEnabled: false,
      captionStyle: 'bold-bottom',
      transcriptText: '',
      cropFocus: 'center',
      cropFocusX: 0.5,
      trimSilence: false,
      loudnessNormalize: true,
    });
    assert.equal(
      aboveThresholdExport.manifest?.loudnessNormalization?.applied,
      true,
      `Expected quiet audible source (-52 dBFS > -60 LUFS) to normalize cleanly; warnings=${JSON.stringify(aboveThresholdExport.manifest?.exportWarnings)}`
    );
    const aboveLoudness = await analyzeLoudness('ffmpeg', aboveThresholdExport.outputPath);
    assert.ok(
      aboveLoudness.inputI >= -15.5 && aboveLoudness.inputI <= -12.5,
      `Expected normalized -52 dBFS tone near -14 LUFS, got ${aboveLoudness.inputI}`
    );

    // Item 13: Pre-FFmpeg write failures clean up ALL temp text/SRT/ASS files
    for (const hookPoint of ['after_hook', 'after_srt', 'after_ass'] as const) {
      await assert.rejects(
        () =>
          adapter.exportVerticalClip({
            inputPath: normalSrc,
            outputFileName: `prefail_${hookPoint}.mp4`,
            startSeconds: 0,
            endSeconds: 3.0,
            captionsEnabled: true,
            captionStyle: 'bold-bottom',
            transcriptText: sampleTranscript,
            words: sampleWords,
            cropFocus: 'center',
            trimSilence: false,
            loudnessNormalize: true,
            hookText: 'Temp cleanup check',
            requiredOverlayText: 'REQUIRED LINE',
            _testHooks: { failBeforeFfmpeg: hookPoint },
          }),
        /Injected pre-FFmpeg failure/
      );
      const leakedFiles = fs
        .readdirSync(TEST_OUT_DIR)
        .filter((f) => f.includes(`prefail_${hookPoint}`));
      assert.deepEqual(
        leakedFiles,
        [],
        `Pre-FFmpeg failure (${hookPoint}) leaked temp files: ${JSON.stringify(leakedFiles)}`
      );
    }

    // Item 3 & Item 16: Atomic 3-file commit & rollback + actionable open-file EBUSY error
    // Fresh export failing at manifest rename leaves NO partial MP4, SRT, or manifest
    await assert.rejects(
      () =>
        adapter.exportVerticalClip({
          inputPath: normalSrc,
          outputFileName: 'atomic_fresh_fail.mp4',
          startSeconds: 0,
          endSeconds: 3.0,
          captionsEnabled: true,
          captionStyle: 'bold-bottom',
          transcriptText: sampleTranscript,
          words: sampleWords,
          cropFocus: 'center',
          trimSilence: false,
          loudnessNormalize: true,
          _testHooks: { failRenameStage: 'manifest' },
        }),
      /Simulated manifest rename failure/
    );
    const freshFailLeftovers = fs
      .readdirSync(TEST_OUT_DIR)
      .filter((f) => f.startsWith('atomic_fresh_fail'));
    assert.deepEqual(
      freshFailLeftovers,
      [],
      `Fresh atomic commit failure left files behind: ${JSON.stringify(freshFailLeftovers)}`
    );

    // Overwriting an existing valid set: if rename fails at ANY stage (mp4, srt, manifest), previous MP4+SRT+manifest set stays completely untouched
    const seedSet = await adapter.exportVerticalClip({
      inputPath: normalSrc,
      outputFileName: 'atomic_existing_set.mp4',
      startSeconds: 0,
      endSeconds: 3.0,
      captionsEnabled: true,
      captionStyle: 'bold-bottom',
      transcriptText: sampleTranscript,
      words: sampleWords,
      cropFocus: 'center',
      trimSilence: false,
      loudnessNormalize: true,
    });
    const origMp4Buf = fs.readFileSync(seedSet.outputPath);
    const origSrtText = fs.readFileSync(seedSet.srtPath!, 'utf8');
    const origManifestText = fs.readFileSync(seedSet.manifestPath!, 'utf8');

    for (const failStage of ['mp4', 'srt', 'manifest'] as const) {
      await assert.rejects(
        () =>
          adapter.exportVerticalClip({
            inputPath: normalSrc,
            outputFileName: 'atomic_existing_set.mp4',
            startSeconds: 1.0,
            endSeconds: 4.5,
            captionsEnabled: true,
            captionStyle: 'bold-bottom',
            transcriptText: `Updated transcript rollback test at ${failStage}`,
            cropFocus: 'right',
            trimSilence: false,
            loudnessNormalize: true,
            _testHooks: { failRenameStage: failStage },
          }),
        new RegExp(`Simulated ${failStage} rename failure`)
      );
      assert.deepEqual(
        fs.readFileSync(seedSet.outputPath),
        origMp4Buf,
        `Rollback after ${failStage} failure must restore exact prior MP4 bytes`
      );
      assert.equal(
        fs.readFileSync(seedSet.srtPath!, 'utf8'),
        origSrtText,
        `Rollback after ${failStage} failure must restore exact prior SRT`
      );
      assert.equal(
        fs.readFileSync(seedSet.manifestPath!, 'utf8'),
        origManifestText,
        `Rollback after ${failStage} failure must restore exact prior manifest`
      );
      const setLeftovers = fs
        .readdirSync(TEST_OUT_DIR)
        .filter(
          (f) =>
            f.startsWith('atomic_existing_set') &&
            !['atomic_existing_set.mp4', 'atomic_existing_set.srt', 'atomic_existing_set.export.json'].includes(f)
        );
      assert.deepEqual(
        setLeftovers,
        [],
        `Rollback (${failStage}) left extra backup/temp files behind: ${JSON.stringify(setLeftovers)}`
      );
    }

    // Double failure: commit fails at srt AND rollback restore fails at mp4 -> .bak_ file MUST remain on disk with recovery path in error
    await assert.rejects(
      () =>
        adapter.exportVerticalClip({
          inputPath: normalSrc,
          outputFileName: 'atomic_existing_set.mp4',
          startSeconds: 1.0,
          endSeconds: 4.5,
          captionsEnabled: true,
          captionStyle: 'bold-bottom',
          transcriptText: 'Updated transcript double failure test',
          cropFocus: 'right',
          trimSilence: false,
          loudnessNormalize: true,
          _testHooks: { failRenameStage: 'srt', failRollbackRestoreStage: 'mp4' },
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return (
          msg.includes('Simulated srt rename failure') &&
          msg.includes('Previous export backup preserved at:') &&
          msg.includes('.bak_')
        );
      }
    );
    const preservedBackups = fs
      .readdirSync(TEST_OUT_DIR)
      .filter((f) => f.startsWith('atomic_existing_set.mp4.bak_'));
    assert.equal(
      preservedBackups.length,
      1,
      `Double-failure rollback must preserve .mp4.bak_* on disk instead of deleting it; found=${JSON.stringify(preservedBackups)}`
    );
    assert.deepEqual(
      fs.readFileSync(path.join(TEST_OUT_DIR, preservedBackups[0])),
      origMp4Buf,
      'Preserved .mp4.bak_* must retain the intact prior export bytes'
    );
    // Restore preserved backup back for the subsequent EBUSY test
    fs.renameSync(path.join(TEST_OUT_DIR, preservedBackups[0]), seedSet.outputPath);

    // Item 16: EBUSY on open target file produces clear actionable message & leaves set intact
    await assert.rejects(
      () =>
        adapter.exportVerticalClip({
          inputPath: normalSrc,
          outputFileName: 'atomic_existing_set.mp4',
          startSeconds: 0.5,
          endSeconds: 3.5,
          captionsEnabled: true,
          captionStyle: 'bold-bottom',
          transcriptText: sampleTranscript,
          cropFocus: 'center',
          trimSilence: false,
          loudnessNormalize: true,
          _testHooks: { failRenameStage: 'mp4', renameErrorCode: 'EBUSY' },
        }),
      /Close the preview\/player using this file and export again \(EBUSY\)/
    );
    assert.deepEqual(fs.readFileSync(seedSet.outputPath), origMp4Buf, 'EBUSY abort must leave prior MP4 untouched');

    // Loudness disabled warning must also appear in exportWarnings
    const normOffWarnManifest = JSON.parse(
      fs.readFileSync(path.join(TEST_OUT_DIR, '06_norm_off_test.export.json'), 'utf8')
    ) as ExportManifest;
    assert.ok(
      normOffWarnManifest.exportWarnings?.some((w) => w.includes('Loudness normalization not applied')),
      `Expected loudness disabled warning, got ${JSON.stringify(normOffWarnManifest.exportWarnings)}`
    );

    console.log('\n[Phase 1 Verification Telemetry]\n' + telemetrySummary.join('\n'));
  });
});
