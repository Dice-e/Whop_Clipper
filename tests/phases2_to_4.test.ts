import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import type { Campaign, ExportManifest, TranscriptSegmentSuggestion, TranscriptWordTiming } from '../src/types/clipper.ts';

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

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'whop-clipper-p2to4-'));
const TEST_DATA_DIR = path.join(TEST_ROOT, 'data');
const TEST_OUT_DIR = path.join(TEST_ROOT, 'exports');
fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
fs.mkdirSync(TEST_OUT_DIR, { recursive: true });

process.env.WHOP_CLIPPER_DATA_DIR = TEST_DATA_DIR;
process.env.WHOP_CLIPPER_EMBEDDED = '1';

const {
  closeDb,
  createCampaign,
  createClip,
  createPublishQueueItem,
  createSourceVideo,
  getCampaignById,
  getClipById,
  getDb,
  listClips,
  markClipExported,
  markPublishQueueItemPosted,
  MOCK_TRANSCRIPT_BLOCK_ERROR,
  restoreWorkspaceBackup,
  saveSourceVideoTranscript,
  setPublishQueueApproval,
  updateClip,
  updateSourceVideoTerms,
} = await import('../server/db.ts');
const { createApp } = await import('../server.ts');
const { getPublicLocalSettings, updateLocalSettings } = await import('../server/settings.ts');
const {
  buildWhisperInitialPrompt,
  computeMeanWordProbability,
  formatWhisperExecutionError,
  getCropFilter,
  inspectLocalMediaFile,
  LocalCliMediaProcessorAdapter,
  LocalCliTranscriberAdapter,
  previewSilenceTrim,
  renderCroppedFramingPreview,
  resolveCropFocusX,
} = await import('../server/media/localCliAdapter.ts');
const { MockMediaProcessorAdapter, MockTranscriberAdapter } = await import('../server/media/mockAdapter.ts');
const { parseKeepRanges, timeTranscriptWords } = await import('../server/media/timing.ts');
const { buildExportBaseName } = await import('../server/media/naming.ts');
const {
  applyCorrectionsDictionary,
  applyTranscriptCorrections,
  autoEditExistingClip,
  autoEditFromCandidate,
  buildPostingPackForClips,
  dedupeTermsCsv,
  extractCampaignGlossary,
  parseCampaignLengthBounds,
} = await import('../server/integrations/autoEditService.ts');
const {
  buildTranscriptWindows,
  evaluateEditorialCandidate,
  getAutoFindJob,
  selectNonOverlapping,
  snapAndFilterAutoFindCandidates,
  startAutoFindJob,
} = await import('../server/integrations/autoFindService.ts');
const { executeAssistantAction } = await import('../server/integrations/appAssistant.ts');
const ollamaAiMod = await import('../server/integrations/ollamaAi.ts');
const { refineClipBoundaries } = await import('../server/integrations/boundaryService.ts');
const {
  runLayer1DeterministicChecks,
  runPostExportFinalCheck,
} = await import('../server/integrations/finalCheckService.ts');
const {
  chunkWords,
  getActiveCaptionSlice,
  splitCaptionWordsIntoBalancedLines,
} = await import('../src/shared/captions.ts');
const { clampCandidateEditWindow } = await import('../src/shared/clipRules.ts');

async function createSplitColorVideo(
  ffmpegPath: string,
  targetPath: string,
  opts: { durationSec: number; leadingBlackSec?: number; withAudio?: boolean; gapAtSec?: [number, number] }
): Promise<void> {
  const d = opts.durationSec;
  const lead = opts.leadingBlackSec ?? 0;
  // Left half crimson (#d22828), right half bright blue (#1e64dc) with gentle frame luma modulation (avoids freeze detection & huge bitrate)
  let filterComplex =
    `color=c=#d22828:s=960x1080:d=${d}:r=30[L];` +
    `color=c=#1e64dc:s=960x1080:d=${d}:r=30[R];` +
    `[L][R]hstack=inputs=2,eq=brightness='0.05*sin(2*PI*t)':eval=frame`;
  if (lead > 0) {
    filterComplex += `,drawbox=x=0:y=0:w=iw:h=ih:color=black@1:t=fill:enable='lt(t\\,${lead})'`;
  }
  filterComplex += '[v]';

  const args = ['-y'];
  if (opts.withAudio !== false) {
    if (opts.gapAtSec) {
      const [gStart, gEnd] = opts.gapAtSec;
      args.push(
        '-f',
        'lavfi',
        '-i',
        `aevalsrc=0.18*sin(2*PI*440*t)*not(between(t\\,${gStart}\\,${gEnd})):c=stereo:s=48000:d=${d}`
      );
    } else {
      args.push('-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${d}`);
    }
  }
  args.push('-filter_complex', filterComplex, '-map', '[v]');
  if (opts.withAudio !== false) {
    args.push('-map', '0:a', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000');
  }
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-shortest', targetPath);
  await execFileAsync(ffmpegPath, args, { maxBuffer: 12 * 1024 * 1024 });
}

async function sampleCenterRgb(ffmpegPath: string, videoPath: string, atSec = 1.0): Promise<{ r: number; g: number; b: number }> {
  const { stdout } = await execFileAsync(
    ffmpegPath,
    [
      '-ss',
      String(atSec),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-vf',
      'crop=16:16:532:450',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 }
  );
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  const count = stdout.length / 3;
  for (let i = 0; i < stdout.length; i += 3) {
    rSum += stdout[i];
    gSum += stdout[i + 1];
    bSum += stdout[i + 2];
  }
  return {
    r: Math.round(rSum / count),
    g: Math.round(gSum / count),
    b: Math.round(bSum / count),
  };
}

describe('Phases 2–4: Transcription accuracy, Clip Plan & Framing, Silence Guardrails & QA', () => {
  before(() => {
    updateLocalSettings({
      ffmpegPath: 'ffmpeg',
      outputDir: TEST_OUT_DIR,
      ollamaUrl: 'http://127.0.0.1:19999',
    });
  });

  after(() => {
    closeDb();
    fs.rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  test('Phase 2: Default Whisper model is small, cache dir set, prompt honors videoType & jargon, real probabilities & clean errors', () => {
    const pub = getPublicLocalSettings();
    assert.equal(pub.whisperModel, 'small');
    assert.ok(pub.whisperCacheDir && pub.whisperCacheDir.endsWith(path.join('models', 'whisper')));

    const talkingPrompt = buildWhisperInitialPrompt({
      termsJargon: 'Chalamet, Arrakis',
      videoType: 'talking',
    });
    assert.ok(talkingPrompt.includes('Um, uh, like, you know, so basically,'));
    assert.ok(talkingPrompt.includes('Chalamet') && talkingPrompt.includes('Arrakis'));

    const sportsPrompt = buildWhisperInitialPrompt({
      termsJargon: 'Kobe, Lakers',
      videoType: 'sports',
    });
    assert.ok(!sportsPrompt.includes('Um, uh,'));
    assert.ok(sportsPrompt.includes('Kobe') && sportsPrompt.includes('Lakers'));

    const gamingPrompt = buildWhisperInitialPrompt({ videoType: 'gaming' });
    assert.equal(gamingPrompt, '');

    const script = new LocalCliTranscriberAdapter().buildInlineScript();
    assert.ok(script.includes('"download_root"'));
    assert.ok(script.includes('condition_on_previous_text'));
    assert.ok(script.includes('min_silence_duration_ms'));
    assert.ok(script.includes('"probability"'));

    assert.equal(computeMeanWordProbability([]), null);
    assert.equal(computeMeanWordProbability([{ word: 'Hi', start: 0, end: 0.2 }]), null);
    assert.equal(
      computeMeanWordProbability([
        { word: 'Arrakis', start: 0, end: 0.4, probability: 0.48 },
        { word: 'is', start: 0.42, end: 0.52, probability: 0.96 },
      ]),
      0.72
    );

    assert.ok(formatWhisperExecutionError('huggingface ConnectionError', 'small', '/tmp/w').includes('/tmp/w'));
    assert.ok(formatWhisperExecutionError('CUDA out of memory', 'medium', '/tmp/w').includes('GPU/CUDA'));
    assert.ok(formatWhisperExecutionError("No module named 'faster_whisper'", 'small', '/tmp/w').includes('faster-whisper'));
  });

  test('Phase 2: Glossary & corrections dictionary fix misspellings while preserving exact word timings', () => {
    const mockCampaign = {
      id: 'c1',
      name: 'Dune Clipping',
      termsJargon: 'Arrakis, MuadDib, Bene Gesserit',
      correctionsDictionary: [
        { heard: 'arakas', correct: 'Arrakis' },
        { heard: 'muad dib', correct: 'MuadDib' },
      ],
      rules: [],
    } as unknown as Campaign;

    const dictText = applyCorrectionsDictionary(
      'On the dunes of arakas we called out to muad dib.',
      mockCampaign.correctionsDictionary
    );
    assert.equal(dictText, 'On the dunes of Arrakis we called out to MuadDib.');

    const glossary = extractCampaignGlossary(mockCampaign);
    const fullText = applyTranscriptCorrections(
      'We survive on arakas today.',
      glossary,
      mockCampaign.correctionsDictionary
    );
    assert.equal(fullText, 'We survive on Arrakis today.');

    const timedSource: TranscriptWordTiming[] = [
      { word: 'We', start: 10.0, end: 10.2, probability: 0.95 },
      { word: 'survive', start: 10.25, end: 10.7, probability: 0.92 },
      { word: 'on', start: 10.75, end: 10.9, probability: 0.98 },
      { word: 'arakas', start: 10.95, end: 11.45, probability: 0.44 },
      { word: 'today.', start: 11.5, end: 11.9, probability: 0.94 },
    ];
    const retimed = timeTranscriptWords(fullText, timedSource, 10.0, 12.0);
    assert.equal(retimed.length, 5);
    assert.equal(retimed[3].word, 'Arrakis');
    assert.ok(Math.abs(retimed[3].start - 0.95) < 0.2 && Math.abs(retimed[3].end - 1.45) < 0.25);
  });

  test('Phase 3: Length bounds default 25-45s, editorial scoring favors complete openers/closers, and boundary snapping avoids cutting words & trims dead black', async (t) => {
    if (!(await hasFfmpeg())) {
      t.skip('ffmpeg not found on PATH — skipping FFmpeg integration test');
      return;
    }
    const defaultBounds = parseCampaignLengthBounds(['Include captions', 'No watermarks']);
    assert.deepEqual(defaultBounds, { minSeconds: 25, maxSeconds: 45 });

    const ruleBounds = parseCampaignLengthBounds(['Clips must be 15-35 seconds long']);
    assert.deepEqual(ruleBounds, { minSeconds: 15, maxSeconds: 35 });

    const goodCand = evaluateEditorialCandidate({
      text: 'Watch why this desert storm changed every house in Arrakis forever.',
      startSeconds: 10,
      endSeconds: 42,
      minSeconds: 25,
      maxSeconds: 45,
      campaignKeywords: ['arrakis'],
      hasLoudnessPeakInWindow: true,
    });
    const weakCand = evaluateEditorialCandidate({
      text: 'And then they walked into the sand and',
      startSeconds: 60,
      endSeconds: 70,
      minSeconds: 25,
      maxSeconds: 45,
      campaignKeywords: ['arrakis'],
      longestSilenceGapSeconds: 8,
    });
    assert.ok(goodCand.score > weakCand.score + 2, `Expected good (${goodCand.score}) >> weak (${weakCand.score})`);

    const leadBlackPath = path.join(TEST_ROOT, 'lead_black.mp4');
    await createSplitColorVideo('ffmpeg', leadBlackPath, {
      durationSec: 7,
      leadingBlackSec: 1.5,
      withAudio: true,
    });

    const words: TranscriptWordTiming[] = [
      { word: 'Prior', start: 0.8, end: 1.55 },
      { word: 'Wait', start: 2.2, end: 2.5 },
      { word: 'for', start: 2.55, end: 2.8 },
      { word: 'it', start: 2.85, end: 3.15 },
      { word: 'now.', start: 3.2, end: 3.7 },
    ];
    const snapped = await refineClipBoundaries({
      startSeconds: 1.9,
      endSeconds: 5.2,
      sourceDuration: 7,
      words,
      ffmpegPath: 'ffmpeg',
      inputPath: leadBlackPath,
      minDurationSeconds: 2,
      maxDurationSeconds: 10,
    });
    assert.ok(snapped.startSeconds >= 1.75 && snapped.startSeconds <= 2.1, `Unexpected snapped start: ${snapped.startSeconds}`);
    assert.ok(snapped.endSeconds >= 3.9 && snapped.endSeconds <= 4.3, `Unexpected snapped end: ${snapped.endSeconds}`);

    const deadBlackSnapped = await refineClipBoundaries({
      startSeconds: 0.0,
      endSeconds: 6.0,
      sourceDuration: 7,
      words: [],
      ffmpegPath: 'ffmpeg',
      inputPath: leadBlackPath,
      minDurationSeconds: 2,
      maxDurationSeconds: 10,
    });
    assert.ok(deadBlackSnapped.startSeconds >= 1.2, `Expected dead black lead-in trim >= 1.2s, got ${deadBlackSnapped.startSeconds}`);
  });

  test('Phase 3: Continuous cropFocusX shifts FFmpeg crop accurately, 3-frame preview renders, and silence guardrails protect pacing', async (t) => {
    if (!(await hasFfmpeg())) {
      t.skip('ffmpeg not found on PATH — skipping FFmpeg integration test');
      return;
    }
    assert.equal(resolveCropFocusX('left'), 0);
    assert.equal(resolveCropFocusX('center'), 0.5);
    assert.equal(resolveCropFocusX('right'), 1);
    assert.equal(resolveCropFocusX('center', 0.25), 0.25);
    assert.ok(getCropFilter('center', 1920, 0.25).includes('*0.25'));

    const splitSrc = path.join(TEST_ROOT, 'split_color_gap.mp4');
    await createSplitColorVideo('ffmpeg', splitSrc, {
      durationSec: 6.0,
      withAudio: true,
      gapAtSec: [2.0, 3.6],
    });

    const adapter = new LocalCliMediaProcessorAdapter();
    const [leftOut, rightOut] = await Promise.all([
      adapter.exportVerticalClip({
        inputPath: splitSrc,
        outputFileName: 'crop_left_check.mp4',
        startSeconds: 0,
        endSeconds: 4,
        captionsEnabled: false,
        captionStyle: 'bold-bottom',
        transcriptText: '',
        cropFocus: 'left',
        cropFocusX: 0.05,
        trimSilence: false,
        zoomMode: 'none',
        layoutMode: 'single',
        loudnessNormalize: true,
      }),
      adapter.exportVerticalClip({
        inputPath: splitSrc,
        outputFileName: 'crop_right_check.mp4',
        startSeconds: 0,
        endSeconds: 4,
        captionsEnabled: false,
        captionStyle: 'bold-bottom',
        transcriptText: '',
        cropFocus: 'right',
        cropFocusX: 0.95,
        trimSilence: false,
        zoomMode: 'none',
        layoutMode: 'single',
        loudnessNormalize: true,
      }),
    ]);

    const leftRgb = await sampleCenterRgb('ffmpeg', leftOut.outputPath, 1.0);
    const rightRgb = await sampleCenterRgb('ffmpeg', rightOut.outputPath, 1.0);
    assert.ok(leftRgb.r > leftRgb.b + 80, `Left crop should sample crimson side, got ${JSON.stringify(leftRgb)}`);
    assert.ok(rightRgb.b > rightRgb.r + 80, `Right crop should sample blue side, got ${JSON.stringify(rightRgb)}`);

    const leftManifest = JSON.parse(fs.readFileSync(leftOut.manifestPath!, 'utf8')) as ExportManifest;
    assert.equal(leftManifest.cropFocusX, 0.05);

    const framingPreview = await renderCroppedFramingPreview({
      ffmpegPath: 'ffmpeg',
      inputPath: splitSrc,
      hasLocalFile: true,
      startSeconds: 0,
      endSeconds: 4,
      cropFocus: 'left',
      cropFocusX: 0.05,
      isHdr: false,
      durationSeconds: 6,
      captionStyle: 'bold-bottom',
      captionsEnabled: true,
      transcriptText: 'Watch the desert power unfold right here.',
      layoutMode: 'single',
    });
    assert.equal(framingPreview.frames.length, 3);
    assert.ok(framingPreview.frames.every((f) => f.imageDataUrl && f.imageDataUrl.startsWith('data:image/jpeg;base64,')));
    assert.ok(framingPreview.warnings.length >= 1, 'Extreme edge crop should include edge framing warning');

    const keeps = parseKeepRanges(
      'silence_start: 1.0\nsilence_end: 1.45\nsilence_start: 2.0\nsilence_end: 3.6',
      5.0,
      30
    );
    assert.equal(keeps.length, 2, 'Micro-cut <0.4s savings must be skipped');
    assert.ok(keeps[0].end > 2.0 && keeps[0].end < 2.25, '0.15s padding should stay after speech');
    assert.ok(keeps[1].start < 3.6 && keeps[1].start > 3.35, '0.15s padding should stay before resume');

    const mediaInfo = await inspectLocalMediaFile('ffmpeg', splitSrc);
    const silenceStats = await previewSilenceTrim({
      ffmpegPath: 'ffmpeg',
      inputPath: splitSrc,
      hasLocalFile: true,
      startSeconds: 0,
      endSeconds: 5.5,
      transcriptText: Array.from({ length: 18 }, () => 'Desert power rises quickly.').join(' '),
      mediaInfo,
    });
    assert.ok(silenceStats.removals.length >= 1, 'Should detect the 1.6s silence gap');
    assert.ok(silenceStats.totalRemovedSeconds >= 0.8);
    assert.equal(silenceStats.shouldWarn, true, 'Removing >25% or hitting >190 WPM must trigger guardrail warning');
  });

  test('Phase 4: Layer 1 deterministic checks run offline, verify technical QA, and flag issues without mutating settings', async (t) => {
    if (!(await hasFfmpeg())) {
      t.skip('ffmpeg not found on PATH — skipping FFmpeg integration test');
      return;
    }
    const cleanSrc = path.join(TEST_ROOT, 'clean_qa_src.mp4');
    await createSplitColorVideo('ffmpeg', cleanSrc, { durationSec: 8.0, withAudio: true });

    const adapter = new LocalCliMediaProcessorAdapter();
    const cleanExport = await adapter.exportVerticalClip({
      inputPath: cleanSrc,
      outputFileName: 'layer1_clean.mp4',
      startSeconds: 0.5,
      endSeconds: 7.0,
      captionsEnabled: true,
      captionStyle: 'bold-bottom',
      transcriptText: 'Long live the fighters of Arrakis.',
      cropFocus: 'center',
      cropFocusX: 0.5,
      trimSilence: false,
      zoomMode: 'none',
      layoutMode: 'single',
      loudnessNormalize: true,
    });

    const qaOffline = await runPostExportFinalCheck({
      exportedFilePath: cleanExport.outputPath,
      expectedDurationSeconds: 6.5,
      loudnessNormalizeEnabled: true,
      captionsEnabled: true,
      hasSpeech: true,
      requireAudioStream: true,
      forceLocalFiles: true,
    });
    assert.equal(qaOffline.layer1Passed, true, `Expected Layer 1 pass: ${JSON.stringify(qaOffline.layer1Checks)}`);
    assert.equal(qaOffline.layer2Status, 'skipped_offline');
    assert.ok(qaOffline.layer1Checks && qaOffline.layer1Checks.length >= 5);
    assert.ok(qaOffline.layer1Checks.every((c) => c.status !== 'warn'));

    const badDurCheck = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: cleanExport.outputPath,
      expectedDurationSeconds: 18.0,
      loudnessNormalizeEnabled: true,
      captionsEnabled: true,
    });
    assert.equal(badDurCheck.passed, false);
    assert.ok(badDurCheck.checks.some((c) => c.id === 'duration_match' && c.status === 'warn'));

    const blackLeadSrc = path.join(TEST_ROOT, 'black_opener_export.mp4');
    await createSplitColorVideo('ffmpeg', blackLeadSrc, {
      durationSec: 5.0,
      leadingBlackSec: 1.2,
      withAudio: true,
    });
    const blackExport = await adapter.exportVerticalClip({
      inputPath: blackLeadSrc,
      outputFileName: 'layer1_black.mp4',
      startSeconds: 0,
      endSeconds: 4.5,
      captionsEnabled: true,
      captionStyle: 'bold-bottom',
      transcriptText: 'Watch closely.',
      cropFocus: 'center',
      cropFocusX: 0.5,
      trimSilence: false,
      zoomMode: 'none',
      layoutMode: 'single',
      loudnessNormalize: true,
    });
    const blackQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: blackExport.outputPath,
      expectedDurationSeconds: 4.5,
      loudnessNormalizeEnabled: true,
      captionsEnabled: true,
    });
    assert.equal(blackQa.passed, false);
    assert.ok(blackQa.checks.some((c) => c.id === 'black_opening' && c.status === 'warn'));
  });

  test('Regression Fixture (Dune 6:56 multi-moment plan -> 6 approved Clean Edit 9:16 exports -> Layer 1 QA pass)', async (t) => {
    if (!(await hasFfmpeg())) {
      t.skip('ffmpeg not found on PATH — skipping FFmpeg integration test');
      return;
    }
    const camp = createCampaign({
      name: 'Dune Trailer Reaction & Breakdowns',
      link: 'https://whop.com/dune-clipping',
      payPer1kViews: 2.0,
      budget: 2500,
      allowedPlatforms: ['TikTok', 'YouTube Shorts', 'Instagram Reels'],
      deadline: '2027-02-01',
      sourceFootageLink: '',
      termsJargon: 'Arrakis, MuadDib, Bene Gesserit, Chani',
      correctionsDictionary: [{ heard: 'arakas', correct: 'Arrakis' }],
      status: 'active',
      rules: ['Burn captions clearly', 'Clips 25-45 seconds'].map((ruleText) => ({
        ruleText,
        isRequired: true,
      })),
    });

    const duneSrc = path.join(TEST_ROOT, 'dune_fixture.mp4');
    await createSplitColorVideo('ffmpeg', duneSrc, { durationSec: 16, withAudio: true });

    const sourceVid = createSourceVideo({
      campaignId: camp.id,
      fileName: 'dune_656_breakdown.mp4',
      filePath: duneSrc,
      durationSeconds: 416,
      width: 1920,
      height: 1080,
      fps: 30,
      termsJargon: 'Arrakis',
      adapterMode: 'local',
    });
    const updatedVid = updateSourceVideoTerms(sourceVid.id, 'Arrakis, Feyd-Rautha');
    assert.equal(updatedVid?.termsJargon, 'Arrakis, Feyd-Rautha');

    const glossary = extractCampaignGlossary({
      ...camp,
      termsJargon: `${camp.termsJargon}, ${updatedVid?.termsJargon || ''}`,
    });

    const plannedMoments = [
      { title: 'Why Arrakis Matters', start: 0, end: 2.2, transcript: 'arakas holds everything the imperium depends on.' },
      { title: 'The Litany Against Fear', start: 2.5, end: 4.7, transcript: 'Fear is the mind killer when facing the unknown.' },
      { title: 'Riding The Sandworm', start: 5.0, end: 7.2, transcript: 'Nothing in the desert prepares you for that scale.' },
      { title: 'Chani Sees The Prophecy', start: 7.5, end: 9.7, transcript: 'Chani questions every sign written before their arrival.' },
      { title: 'Feyd Rautha Arena Duel', start: 10.0, end: 12.2, transcript: 'Black and white contrast turns the arena brutally tense.' },
      { title: 'Ending Shot Breakdown', start: 12.5, end: 14.7, transcript: 'That closing glance changes the entire next chapter.' },
    ];

    const adapter = new LocalCliMediaProcessorAdapter();
    for (let i = 0; i < plannedMoments.length; i++) {
      const m = plannedMoments[i];
      const clip = createClip({
        campaignId: camp.id,
        sourceVideoId: sourceVid.id,
        title: m.title,
        sourceFileName: sourceVid.fileName,
        sourceFilePath: duneSrc,
        sourceDuration: 416,
        startSeconds: m.start,
        endSeconds: m.end,
        transcriptText: applyTranscriptCorrections(m.transcript, glossary, camp.correctionsDictionary),
      });

      assert.equal(clip.zoomMode, 'none');
      assert.equal(clip.trimSilence, false);
      assert.equal(clip.layoutMode, 'single');
      assert.equal(clip.hookText, '');
      assert.equal(clip.cropFocus, 'center');
      assert.equal(clip.cropFocusX, 0.5);
      assert.ok(clip.transcriptText.includes('Arrakis') || i > 0);

      const allClips = listClips(camp.id);
      const baseName = buildExportBaseName(clip, allClips, allClips, TEST_OUT_DIR);
      assert.ok(baseName.startsWith(`0${i + 1}_`), `Expected ${baseName} to be 0${i + 1}_ prefixed`);

      const exp = await adapter.exportVerticalClip({
        inputPath: duneSrc,
        outputFileName: `${baseName}.mp4`,
        startSeconds: clip.startSeconds,
        endSeconds: clip.endSeconds,
        captionsEnabled: clip.captionsEnabled,
        captionStyle: clip.captionStyle,
        transcriptText: clip.transcriptText,
        cropFocus: clip.cropFocus,
        cropFocusX: clip.cropFocusX,
        trimSilence: clip.trimSilence,
        zoomMode: clip.zoomMode,
        layoutMode: clip.layoutMode,
        loudnessNormalize: clip.loudnessNormalize,
      });

      assert.ok(fs.existsSync(exp.outputPath));
      assert.ok(exp.srtPath && fs.existsSync(exp.srtPath));
      assert.ok(exp.manifestPath && fs.existsSync(exp.manifestPath));

      const qa = await runPostExportFinalCheck({
        exportedFilePath: exp.outputPath,
        expectedDurationSeconds: clip.endSeconds - clip.startSeconds,
        loudnessNormalizeEnabled: clip.loudnessNormalize,
        captionsEnabled: clip.captionsEnabled,
        hasSpeech: true,
        requireAudioStream: true,
        forceLocalFiles: true,
      });
      assert.equal(qa.layer1Passed, true, `Dune clip ${i + 1} failed Layer 1 QA: ${JSON.stringify(qa.layer1Checks)}`);
      assert.equal(qa.layer2Status, 'skipped_offline');
    }
  });

  test('Items 1, 2, 10, 11 & 25: All 3 historical crop migration shapes, sentinel NULL migration, and old/new backup restore', () => {
    const prevDataDir = process.env.WHOP_CLIPPER_DATA_DIR;

    const createCampaignSeed = (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE campaigns (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          link TEXT NOT NULL,
          pay_per_1k_views REAL NOT NULL,
          budget REAL NOT NULL,
          allowed_platforms TEXT NOT NULL,
          deadline TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO campaigns VALUES ('c_mig', 'Legacy', 'https://whop.com/c', 1, 100, '["TikTok"]', '2027-01-01', 'active', '2026-01-01', '2026-01-01');
      `);
    };

    try {
      // Shape A: Truly pre-crop_focus_x-column DB (did NOT have crop_focus_x column before upgrade)
      // Must backfill left->0.0, right->1.0, center->0.5 ONCE and stamp crop_focus_version=1.
      const shapeADir = path.join(TEST_ROOT, 'mig_shape_a');
      fs.mkdirSync(shapeADir, { recursive: true });
      const dbA = new DatabaseSync(path.join(shapeADir, 'whop-clipper.db'));
      createCampaignSeed(dbA);
      dbA.exec(`
        CREATE TABLE clips (
          id TEXT PRIMARY KEY,
          campaign_id TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'in_progress',
          source_file_name TEXT NOT NULL DEFAULT '',
          source_file_path TEXT NOT NULL DEFAULT '',
          source_duration REAL DEFAULT 0,
          start_seconds REAL NOT NULL DEFAULT 0,
          end_seconds REAL NOT NULL DEFAULT 30,
          transcript_text TEXT NOT NULL DEFAULT '',
          caption_style TEXT NOT NULL DEFAULT 'bold-bottom',
          captions_enabled INTEGER NOT NULL DEFAULT 1,
          crop_focus TEXT NOT NULL DEFAULT 'center',
          trim_silence INTEGER NOT NULL DEFAULT 0,
          output_file_path TEXT NOT NULL DEFAULT '',
          adapter_mode TEXT NOT NULL DEFAULT 'mock',
          export_notes TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE source_videos (
          id TEXT PRIMARY KEY,
          campaign_id TEXT NOT NULL,
          file_name TEXT NOT NULL,
          file_path TEXT NOT NULL DEFAULT '',
          duration_seconds REAL NOT NULL DEFAULT 0,
          width INTEGER NOT NULL DEFAULT 0,
          height INTEGER NOT NULL DEFAULT 0,
          fps REAL NOT NULL DEFAULT 30,
          transcript_json TEXT NOT NULL DEFAULT '[]',
          transcribed_device TEXT NOT NULL DEFAULT 'none',
          adapter_mode TEXT NOT NULL DEFAULT 'mock',
          created_at TEXT NOT NULL
        );
        INSERT INTO clips (id, campaign_id, title, source_duration, crop_focus, created_at, updated_at) VALUES
          ('a_left', 'c_mig', 'Pre-X Left', 0, 'left', '2026-01-01', '2026-01-01'),
          ('a_center', 'c_mig', 'Pre-X Center', 60, 'center', '2026-01-01', '2026-01-01'),
          ('a_right', 'c_mig', 'Pre-X Right', 0, 'right', '2026-01-01', '2026-01-01');
        INSERT INTO source_videos (id, campaign_id, file_name, duration_seconds, width, height, fps, created_at) VALUES
          ('v_zero', 'c_mig', 'zero_sentinel.mp4', 0, 0, 0, 0, '2026-01-01'),
          ('v_real', 'c_mig', 'real_meta.mp4', 42, 1920, 1080, 30, '2026-01-01');
      `);
      dbA.close();

      closeDb();
      process.env.WHOP_CLIPPER_DATA_DIR = shapeADir;
      const openA1 = getDb();
      const clipsA1 = new Map(listClips('c_mig').map((c) => [c.id, c]));
      assert.equal(clipsA1.get('a_left')?.cropFocusX, 0);
      assert.equal(clipsA1.get('a_center')?.cropFocusX, 0.5);
      assert.equal(clipsA1.get('a_right')?.cropFocusX, 1);
      // Item 11: 0 sentinel converted to NULL, positive values preserved
      assert.equal(clipsA1.get('a_left')?.sourceDuration, null);
      assert.equal(clipsA1.get('a_center')?.sourceDuration, 60);

      const zeroVid = openA1
        .prepare("SELECT duration_seconds, width, height, fps FROM source_videos WHERE id = 'v_zero'")
        .get() as { duration_seconds: number | null; width: number | null; height: number | null; fps: number | null };
      assert.deepEqual({ ...zeroVid }, { duration_seconds: null, width: null, height: null, fps: null });
      const realVid = openA1
        .prepare("SELECT duration_seconds, width, height, fps FROM source_videos WHERE id = 'v_real'")
        .get() as { duration_seconds: number | null; width: number | null; height: number | null; fps: number | null };
      assert.deepEqual({ ...realVid }, { duration_seconds: 42, width: 1920, height: 1080, fps: 30 });

      // Idempotent on restart + deliberate centering to 0.5 survives restart
      const migRowA1 = openA1
        .prepare("SELECT applied_at FROM schema_migrations WHERE id = '20261215_backfill_crop_focus_x'")
        .get() as { applied_at: string };
      updateClip('a_left', { cropFocusX: 0.5 });
      closeDb();
      const openA2 = getDb();
      const migRowA2 = openA2
        .prepare("SELECT applied_at FROM schema_migrations WHERE id = '20261215_backfill_crop_focus_x'")
        .get() as { applied_at: string };
      assert.equal(migRowA2.applied_at, migRowA1.applied_at);
      assert.equal(getClipById('a_left')?.cropFocusX, 0.5);

      // Shape B: Upgrade from every-startup-backfill codebase (crop_focus_x ALREADY exists, NO schema_migrations)
      // A deliberately centred clip that still had ('left', 0.5) MUST stay 0.5 (zero flips on upgrade!).
      const shapeBDir = path.join(TEST_ROOT, 'mig_shape_b');
      fs.mkdirSync(shapeBDir, { recursive: true });
      const dbB = new DatabaseSync(path.join(shapeBDir, 'whop-clipper.db'));
      createCampaignSeed(dbB);
      dbB.exec(`
        CREATE TABLE clips (
          id TEXT PRIMARY KEY,
          campaign_id TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'in_progress',
          source_file_name TEXT NOT NULL DEFAULT '',
          source_file_path TEXT NOT NULL DEFAULT '',
          source_duration REAL DEFAULT 60,
          start_seconds REAL NOT NULL DEFAULT 0,
          end_seconds REAL NOT NULL DEFAULT 30,
          transcript_text TEXT NOT NULL DEFAULT '',
          caption_style TEXT NOT NULL DEFAULT 'bold-bottom',
          captions_enabled INTEGER NOT NULL DEFAULT 1,
          crop_focus TEXT NOT NULL DEFAULT 'center',
          crop_focus_x REAL NOT NULL DEFAULT 0.5,
          trim_silence INTEGER NOT NULL DEFAULT 0,
          output_file_path TEXT NOT NULL DEFAULT '',
          adapter_mode TEXT NOT NULL DEFAULT 'mock',
          export_notes TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO clips (id, campaign_id, title, crop_focus, crop_focus_x, created_at, updated_at) VALUES
          ('b_delib_center', 'c_mig', 'Centered With Legacy Label', 'left', 0.5, '2026-01-01', '2026-01-01'),
          ('b_custom', 'c_mig', 'Custom', 'right', 0.78, '2026-01-01', '2026-01-01');
      `);
      dbB.close();

      closeDb();
      process.env.WHOP_CLIPPER_DATA_DIR = shapeBDir;
      getDb();
      const clipsB = new Map(listClips('c_mig').map((c) => [c.id, c]));
      assert.equal(clipsB.get('b_delib_center')?.cropFocusX, 0.5, 'Shape B deliberate 0.5 must NOT flip to 0.0 on upgrade');
      assert.equal(clipsB.get('b_delib_center')?.cropFocus, 'center', 'Label syncs cleanly to x=0.5 without flipping x');
      assert.equal(clipsB.get('b_custom')?.cropFocusX, 0.78);

      // Shape C: Upgrade from commit 5a032ee shape (has schema_migrations backfill flag, lacks crop_focus_version)
      const shapeCDir = path.join(TEST_ROOT, 'mig_shape_c');
      fs.mkdirSync(shapeCDir, { recursive: true });
      const dbC = new DatabaseSync(path.join(shapeCDir, 'whop-clipper.db'));
      createCampaignSeed(dbC);
      dbC.exec(`
        CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
        INSERT INTO schema_migrations VALUES ('20261215_backfill_crop_focus_x', '2026-12-15T00:00:00.000Z');
        CREATE TABLE clips (
          id TEXT PRIMARY KEY,
          campaign_id TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'in_progress',
          source_file_name TEXT NOT NULL DEFAULT '',
          source_file_path TEXT NOT NULL DEFAULT '',
          source_duration REAL DEFAULT 60,
          start_seconds REAL NOT NULL DEFAULT 0,
          end_seconds REAL NOT NULL DEFAULT 30,
          transcript_text TEXT NOT NULL DEFAULT '',
          caption_style TEXT NOT NULL DEFAULT 'bold-bottom',
          captions_enabled INTEGER NOT NULL DEFAULT 1,
          crop_focus TEXT NOT NULL DEFAULT 'center',
          crop_focus_x REAL NOT NULL DEFAULT 0.5,
          trim_silence INTEGER NOT NULL DEFAULT 0,
          output_file_path TEXT NOT NULL DEFAULT '',
          adapter_mode TEXT NOT NULL DEFAULT 'mock',
          export_notes TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO clips (id, campaign_id, title, crop_focus, crop_focus_x, created_at, updated_at) VALUES
          ('c_centered', 'c_mig', 'Centered After 5a032ee', 'right', 0.5, '2026-01-01', '2026-01-01');
      `);
      dbC.close();

      closeDb();
      process.env.WHOP_CLIPPER_DATA_DIR = shapeCDir;
      const openC = getDb();
      const rowC = getClipById('c_centered');
      assert.equal(rowC?.cropFocusX, 0.5, '5a032ee DB row with 0.5 must stay 0.5');
      assert.equal(rowC?.cropFocus, 'center');
      const verC = openC
        .prepare("SELECT crop_focus_version FROM clips WHERE id = 'c_centered'")
        .get() as { crop_focus_version: number };
      assert.equal(verC.crop_focus_version, 1);

      // Item 1 & Item 10/11: Old & new backup restore shapes
      const restoreRes = restoreWorkspaceBackup({
        version: 1,
        exportedAt: '2026-12-15T00:00:00.000Z',
        tables: {
          campaigns: [
            {
              id: 'c_rst',
              name: 'Restored Camp',
              link: 'https://whop.com/rst',
              pay_per_1k_views: 2,
              budget: 500,
              allowed_platforms: '["TikTok"]',
              deadline: '2027-01-01',
              source_footage_link: '',
              required_overlay_text: '',
              terms_jargon: '',
              corrections_json: '[]',
              status: 'active',
              created_at: '2026-01-01',
              updated_at: '2026-01-01',
            },
          ],
          campaign_rules: [],
          campaign_materials: [],
          source_videos: [
            {
              id: 'sv_unknown_fps',
              campaign_id: 'c_rst',
              file_name: 'unknown.mp4',
              file_path: '',
              duration_seconds: null,
              width: null,
              height: null,
              fps: null,
              transcript_json: '[]',
              transcribed_device: 'none',
              adapter_mode: 'mock',
              created_at: '2026-01-01',
            },
          ],
          clips: [
            // Old backup omitting crop_focus_x entirely
            {
              id: 'r_old_omit',
              campaign_id: 'c_rst',
              title: 'Old Omit X',
              status: 'in_progress',
              source_file_name: 'v.mp4',
              source_file_path: '',
              source_duration: 0,
              start_seconds: 0,
              end_seconds: 15,
              transcript_text: '',
              caption_style: 'bold-bottom',
              captions_enabled: 1,
              crop_focus: 'right',
              trim_silence: 0,
              output_file_path: '',
              adapter_mode: 'mock',
              export_notes: '',
              created_at: '2026-01-01',
              updated_at: '2026-01-01',
            },
            // Old backup with crop_focus='left' and legacy default crop_focus_x=0.5
            {
              id: 'r_old_half',
              campaign_id: 'c_rst',
              title: 'Old Left Half',
              status: 'in_progress',
              source_file_name: 'v.mp4',
              source_file_path: '',
              source_duration: null,
              start_seconds: 0,
              end_seconds: 15,
              transcript_text: '',
              caption_style: 'bold-bottom',
              captions_enabled: 1,
              crop_focus: 'left',
              crop_focus_x: 0.5,
              trim_silence: 0,
              output_file_path: '',
              adapter_mode: 'mock',
              export_notes: '',
              created_at: '2026-01-01',
              updated_at: '2026-01-01',
            },
            // New backup with explicit slider crop_focus_x=0.22 and centered crop_focus_x=0.5
            {
              id: 'r_new_slider',
              campaign_id: 'c_rst',
              title: 'New Explicit Slider',
              status: 'in_progress',
              source_file_name: 'v.mp4',
              source_file_path: '',
              source_duration: 45,
              start_seconds: 0,
              end_seconds: 15,
              transcript_text: '',
              caption_style: 'bold-bottom',
              captions_enabled: 1,
              crop_focus: 'left',
              crop_focus_x: 0.22,
              trim_silence: 0,
              output_file_path: '',
              adapter_mode: 'mock',
              export_notes: '',
              created_at: '2026-01-01',
              updated_at: '2026-01-01',
            },
            {
              id: 'r_new_center',
              campaign_id: 'c_rst',
              title: 'New Centered',
              status: 'in_progress',
              source_file_name: 'v.mp4',
              source_file_path: '',
              source_duration: 45,
              start_seconds: 0,
              end_seconds: 15,
              transcript_text: '',
              caption_style: 'bold-bottom',
              captions_enabled: 1,
              crop_focus: 'center',
              crop_focus_x: 0.5,
              trim_silence: 0,
              output_file_path: '',
              adapter_mode: 'mock',
              export_notes: '',
              created_at: '2026-01-01',
              updated_at: '2026-01-01',
            },
            // New backup (crop_focus_version=1) where ('left', 0.5) MUST stay 0.5 (never remapped as legacy)
            {
              id: 'r_new_v1_left_half',
              campaign_id: 'c_rst',
              title: 'New V1 Deliberate 0.5 With Stale Left Label',
              status: 'in_progress',
              source_file_name: 'v.mp4',
              source_file_path: '',
              source_duration: 45,
              start_seconds: 0,
              end_seconds: 15,
              transcript_text: '',
              caption_style: 'bold-bottom',
              captions_enabled: 1,
              crop_focus: 'left',
              crop_focus_x: 0.5,
              crop_focus_version: 1,
              trim_silence: 0,
              output_file_path: '',
              adapter_mode: 'mock',
              export_notes: '',
              created_at: '2026-01-01',
              updated_at: '2026-01-01',
            },
          ],
          clip_rule_checks: [],
          publish_queue_items: [],
          submissions: [],
        },
      });
      assert.equal(restoreRes.clips, 5);
      const restoredById = new Map(listClips('c_rst').map((c) => [c.id, c]));
      assert.equal(restoredById.get('r_old_omit')?.cropFocusX, 1);
      assert.equal(restoredById.get('r_old_omit')?.cropFocus, 'right');
      assert.equal(restoredById.get('r_old_omit')?.sourceDuration, null);
      assert.equal(restoredById.get('r_old_half')?.cropFocusX, 0);
      assert.equal(restoredById.get('r_old_half')?.cropFocus, 'left');
      assert.equal(restoredById.get('r_new_slider')?.cropFocusX, 0.22);
      assert.equal(restoredById.get('r_new_slider')?.cropFocus, 'left');
      assert.equal(restoredById.get('r_new_center')?.cropFocusX, 0.5);
      assert.equal(restoredById.get('r_new_center')?.cropFocus, 'center');
      assert.equal(
        restoredById.get('r_new_v1_left_half')?.cropFocusX,
        0.5,
        'Backup row with crop_focus_version=1 and ("left", 0.5) must stay 0.5'
      );
      assert.equal(restoredById.get('r_new_v1_left_half')?.cropFocus, 'center');

      const restoredVid = openC
        .prepare("SELECT duration_seconds, width, height, fps FROM source_videos WHERE id = 'sv_unknown_fps'")
        .get() as { duration_seconds: number | null; width: number | null; height: number | null; fps: number | null };
      assert.deepEqual({ ...restoredVid }, { duration_seconds: null, width: null, height: null, fps: null });

      // Label-only vs explicit cropFocusX update semantics (Fix #2)
      const labelLeft = updateClip('r_new_slider', { cropFocus: 'right' });
      assert.equal(labelLeft?.cropFocus, 'right');
      assert.equal(labelLeft?.cropFocusX, 1);

      const explicitWins = updateClip('r_new_slider', { cropFocus: 'left', cropFocusX: 0.72 });
      assert.equal(explicitWins?.cropFocusX, 0.72);
      assert.equal(explicitWins?.cropFocus, 'right');
    } finally {
      closeDb();
      process.env.WHOP_CLIPPER_DATA_DIR = prevDataDir;
      getDb();
    }
  });

  test('Fix #4 & #6: Partial campaign updates preserve omitted fields unless explicitly cleared, and legacy /auto-clips route is removed', async () => {
    const camp = createCampaign({
      name: 'Partial Test Campaign',
      link: 'https://whop.com/partial',
      payPer1kViews: 1.5,
      budget: 500,
      allowedPlatforms: ['TikTok'],
      deadline: '2027-06-01',
      sourceFootageLink: 'https://example.com/vod',
      requiredOverlayText: 'USE CODE TEST',
      termsJargon: 'Arrakis, MuadDib',
      correctionsDictionary: [{ heard: 'arakas', correct: 'Arrakis' }],
      status: 'active',
      rules: [{ ruleText: 'Include captions', isRequired: true }],
    });

    const server = http.createServer(createApp({ localOnly: true }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      // Partial update with only `name` must NOT wipe termsJargon, correctionsDictionary, or requiredOverlayText
      const partialRes = await fetch(`${baseUrl}/api/campaigns/${camp.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed Campaign Only' }),
      });
      assert.equal(partialRes.status, 200);
      const afterPartial = getCampaignById(camp.id)!;
      assert.equal(afterPartial.name, 'Renamed Campaign Only');
      assert.equal(afterPartial.termsJargon, 'Arrakis, MuadDib');
      assert.deepEqual(afterPartial.correctionsDictionary, [{ heard: 'arakas', correct: 'Arrakis' }]);
      assert.equal(afterPartial.requiredOverlayText, 'USE CODE TEST');

      // Explicit empty values DO clear those fields
      const clearRes = await fetch(`${baseUrl}/api/campaigns/${camp.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          termsJargon: '',
          correctionsDictionary: [],
          requiredOverlayText: '',
        }),
      });
      assert.equal(clearRes.status, 200);
      const afterClear = getCampaignById(camp.id)!;
      assert.equal(afterClear.termsJargon, '');
      assert.deepEqual(afterClear.correctionsDictionary, []);
      assert.equal(afterClear.requiredOverlayText, '');

      // Legacy bypass route /api/videos/:id/auto-clips must not exist
      const legacyRes = await fetch(`${baseUrl}/api/videos/nonexistent/auto-clips`, {
        method: 'POST',
      });
      assert.equal(legacyRes.status, 404);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  test('Fix #5, #9 & #12: Case-insensitive terms deduplication, shared preview/export caption parity, and honest mock sidecars', async () => {
    const deduped = dedupeTermsCsv('Arrakis, MuadDib, arakis', 'arrakis, Chani, muaddib, Feyd');
    assert.equal(deduped, 'Arrakis, MuadDib, arakis, Chani, Feyd');
    const dedupedPrompt = buildWhisperInitialPrompt({
      termsJargon: dedupeTermsCsv('Arrakis, MuadDib', 'arrakis, Chani'),
      videoType: 'sports',
    });
    assert.equal(dedupedPrompt, 'Arrakis, MuadDib, Chani');

    // Fix #9: Preview caption slice matches chunkWords + splitCaptionWordsIntoBalancedLines
    const sourceWords: TranscriptWordTiming[] = [
      { word: 'Watch', start: 10.0, end: 10.25 },
      { word: 'how', start: 10.28, end: 10.45 },
      { word: 'fast', start: 10.48, end: 10.72 },
      { word: 'this', start: 10.75, end: 10.95 },
      { word: 'plays', start: 10.98, end: 11.2 },
      { word: 'out.', start: 11.25, end: 11.6 },
      { word: 'Next', start: 11.8, end: 12.1 },
      { word: 'frame', start: 12.15, end: 12.45 },
      { word: 'wins.', start: 12.5, end: 12.85 },
    ];
    const transcript = sourceWords.map((w) => w.word).join(' ');
    const serverTimed = timeTranscriptWords(transcript, sourceWords, 10.0, 14.0);
    const serverChunks = chunkWords(serverTimed, 6);
    assert.equal(serverChunks.length, 2);

    const previewFirst = getActiveCaptionSlice(transcript, 10.55, 10.0, 14.0, sourceWords);
    assert.deepEqual(
      previewFirst.lines,
      splitCaptionWordsIntoBalancedLines(serverChunks[0].words).map((l) => l.map((w) => w.word))
    );
    assert.equal(previewFirst.words[previewFirst.activeWordIndex], 'fast');

    const previewSecond = getActiveCaptionSlice(transcript, 12.2, 10.0, 14.0, sourceWords);
    assert.deepEqual(
      previewSecond.lines,
      splitCaptionWordsIntoBalancedLines(serverChunks[1].words).map((l) => l.map((w) => w.word))
    );
    assert.equal(previewSecond.words[previewSecond.activeWordIndex], 'frame');

    // Fix #12: Mock adapter does not emit fake sidecars or fake manifest
    const mockAdapter = new MockMediaProcessorAdapter();
    const mockExport = await mockAdapter.exportVerticalClip({
      inputPath: 'demo.mp4',
      outputFileName: '01_demo.mp4',
      startSeconds: 0,
      endSeconds: 12,
      captionsEnabled: true,
      captionStyle: 'bold-bottom',
      transcriptText: 'Hello world',
      cropFocus: 'center',
      trimSilence: false,
    });
    assert.equal(mockExport.srtPath, undefined);
    assert.equal(mockExport.manifestPath, undefined);
    assert.equal(mockExport.manifest, undefined);
  });

  test('Fix #8 & Boundary Edge Cases 1–6: Clean Edit reset on autoEditExistingClip, no neighbor bleed, word-boundary bounds & min duration floor', async () => {
    const camp = createCampaign({
      name: 'Edge & Clean Edit Camp',
      link: 'https://whop.com/edges',
      payPer1kViews: 1,
      budget: 500,
      allowedPlatforms: ['TikTok'],
      deadline: '2027-01-01',
      sourceFootageLink: '',
      status: 'active',
      rules: [{ ruleText: 'Clips 25-45 seconds', isRequired: true }],
    });

    const words: TranscriptWordTiming[] = [
      { word: 'Prior', start: 0.8, end: 1.92 }, // within 0.15s of clipStart=2.0 -> must NOT be pulled in
      { word: 'Wait', start: 2.05, end: 2.35 },
      { word: 'for', start: 2.38, end: 2.58 },
      { word: 'the', start: 2.6, end: 2.8 },
      { word: 'drop', start: 2.82, end: 3.18 },
      { word: 'right', start: 3.2, end: 3.55 },
      { word: 'now.', start: 3.6, end: 4.1 },
      { word: 'Trailing', start: 4.15, end: 4.9 }, // within 0.15s of clipEnd=4.2 -> must NOT be pulled in
    ];

    // Edge case 1, 2, 3: no 0.15s neighbor bleed, snappedStart <= firstWord.start, outward 0.1s guard
    const snapped = await refineClipBoundaries({
      startSeconds: 2.0,
      endSeconds: 4.2,
      sourceDuration: 12,
      words,
      ffmpegPath: 'nonexistent-ffmpeg',
      inputPath: '',
      minDurationSeconds: 1.5,
      maxDurationSeconds: 10,
    });
    assert.ok(snapped.startSeconds >= 1.92, `Outward rounding must stay >= prevWord.end (1.92), got ${snapped.startSeconds}`);
    assert.ok(snapped.startSeconds <= 2.05, `Snapped start must not cut into first word Wait (2.05), got ${snapped.startSeconds}`);
    assert.ok(snapped.endSeconds <= 4.15, `Snapped end must not cross into Trailing (4.15), got ${snapped.endSeconds}`);
    assert.ok(snapped.endSeconds >= 4.1, `Snapped end must cover last word now. (4.1), got ${snapped.endSeconds}`);

    // Edge case 4: maxDurationSeconds cap ends on word boundary, never mid-word
    const cappedWords: TranscriptWordTiming[] = [
      { word: 'First', start: 1.0, end: 1.8 },
      { word: 'Second', start: 1.9, end: 2.7 },
      { word: 'Midway', start: 2.8, end: 3.9 }, // crosses maxDuration=2.5 (1.0 + 2.5 = 3.5)
    ];
    const capped = await refineClipBoundaries({
      startSeconds: 1.0,
      endSeconds: 4.2,
      sourceDuration: 10,
      words: cappedWords,
      ffmpegPath: 'nonexistent-ffmpeg',
      inputPath: '',
      minDurationSeconds: 1.0,
      maxDurationSeconds: 2.5,
    });
    assert.ok(capped.endSeconds <= 3.5, `Must respect maxDuration cap (3.5), got ${capped.endSeconds}`);
    assert.ok(capped.endSeconds >= 2.7 && capped.endSeconds < 2.85, `Must snap to end of "Second" (2.7) instead of slicing "Midway", got ${capped.endSeconds}`);

    // Edge case 5: selectNonOverlapping removes overlaps created after snapping
    const deduped = selectNonOverlapping(
      [
        { startSeconds: 10, endSeconds: 36, score: 9.2 },
        { startSeconds: 34, endSeconds: 60, score: 8.8 }, // overlaps post-snap
        { startSeconds: 65, endSeconds: 95, score: 8.1 },
      ],
      10,
      120
    );
    assert.equal(deduped.length, 2);
    assert.equal(deduped[1].startSeconds, 65);

    // Edge case 6: buildTranscriptWindows rejects windows below campaign min (25s) on long video
    const units: TranscriptSegmentSuggestion[] = [
      { id: 'u1', startSeconds: 0, endSeconds: 8, title: 'Short 8s', transcript: 'Short 8s block.', confidence: 0.9 },
      { id: 'u2', startSeconds: 30, endSeconds: 38, title: 'Short 8s 2', transcript: 'Another isolated 8s.', confidence: 0.9 },
    ];
    const sentenceUnits = units.map((u) => ({
      startSeconds: u.startSeconds,
      endSeconds: u.endSeconds,
      text: u.transcript,
    }));
    const windows = buildTranscriptWindows(sentenceUnits, 180, ['test'], 25, 45);
    assert.equal(windows.length, 0, 'Short 8s windows must be rejected when video duration >= 25s');

    // Fix #8: autoEditExistingClip resets advanced edits unless keepAdvancedEdits is true
    const cleanCamp = createCampaign({
      name: 'Clean Edit Reset Camp',
      link: 'https://whop.com/clean-reset',
      payPer1kViews: 1,
      budget: 500,
      allowedPlatforms: ['TikTok'],
      deadline: '2027-01-01',
      sourceFootageLink: '',
      status: 'active',
      rules: [{ ruleText: 'Clips 3-12 seconds', isRequired: true }],
    });
    const srcVid = createSourceVideo({
      campaignId: cleanCamp.id,
      fileName: 'clean_reset.mp4',
      filePath: '',
      durationSeconds: 120,
      width: 1920,
      height: 1080,
      fps: 30,
      adapterMode: 'mock',
    });
    const cleanResetWords: TranscriptWordTiming[] = [
      { word: 'Prior', start: 5.8, end: 6.92 },
      { word: 'Wait', start: 7.05, end: 7.55 },
      { word: 'for', start: 7.6, end: 8.1 },
      { word: 'the', start: 8.15, end: 8.65 },
      { word: 'drop', start: 8.7, end: 9.35 },
      { word: 'right', start: 9.4, end: 9.9 },
      { word: 'now.', start: 9.95, end: 10.45 },
      { word: 'Next', start: 11.2, end: 11.8 },
    ];
    saveSourceVideoTranscript(
      srcVid.id,
      [
        {
          id: 's1',
          startSeconds: 5,
          endSeconds: 40,
          title: 'Main',
          transcript: 'Wait for the drop right now.',
          confidence: 0.92,
          words: cleanResetWords,
        },
      ],
      'cpu',
      'mock'
    );
    const dirtyClip = createClip({
      campaignId: cleanCamp.id,
      sourceVideoId: srcVid.id,
      title: 'Dirty Clip',
      sourceFileName: 'clean_reset.mp4',
      sourceFilePath: '',
      sourceDuration: 120,
      startSeconds: 6.95,
      endSeconds: 11.4,
      transcriptText: 'Wait for the drop right now.',
      captionStyle: 'word-highlight',
      captionsEnabled: false,
      cropFocus: 'center',
      cropFocusX: 0.5,
      trimSilence: true,
      hookText: 'OLD HOOK BANNER',
      zoomMode: 'punch-in',
      layoutMode: 'split-screen',
      loudnessNormalize: false,
      keyMomentStart: 1,
      keyMomentEnd: 3,
      keyMomentSlowMo: 0.5,
      keyMomentZoom: true,
    });

    const mockOllama = http.createServer((req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }));
        return;
      }
      if (req.url === '/api/show') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ capabilities: ['completion'] }));
        return;
      }
      if (req.url === '/api/chat') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                title: 'AI Snapped Title',
                startSeconds: 6.95,
                endSeconds: 11.4,
                cropFocus: 'left',
                hookText: 'Suggested Only Banner',
                postCaption: 'Updated social caption',
                correctedTranscript: 'Wait for the drop right now.',
              }),
            },
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockOllama.listen(0, '127.0.0.1', () => resolve()));
    const ollamaAddr = mockOllama.address();
    assert.ok(ollamaAddr && typeof ollamaAddr === 'object');
    updateLocalSettings({ ollamaUrl: `http://127.0.0.1:${ollamaAddr.port}`, ollamaModel: 'llama3.2:latest' });

    try {
      const resetRes = await autoEditExistingClip(dirtyClip.id, { keepAdvancedEdits: false });
      assert.equal(resetRes.usedAi, true);
      const resetClip = resetRes.clip;
      assert.equal(resetClip.cropFocus, 'left');
      assert.equal(resetClip.cropFocusX, 0);
      assert.ok(resetClip.startSeconds >= 6.92 && resetClip.startSeconds <= 7.05);
      assert.ok(resetClip.endSeconds >= 10.45 && resetClip.endSeconds <= 11.15);
      assert.equal(resetClip.hookText, '');
      assert.equal(resetClip.trimSilence, false);
      assert.equal(resetClip.zoomMode, 'none');
      assert.equal(resetClip.layoutMode, 'single');
      assert.equal(resetClip.captionStyle, 'bold-bottom');
      assert.equal(resetClip.captionsEnabled, true);
      assert.equal(resetClip.loudnessNormalize, true);
      assert.equal(resetClip.keyMomentZoom, false);
      assert.equal(resetClip.keyMomentSlowMo, 1);

      // keepAdvancedEdits: true preserves opted-in effects
      updateClip(dirtyClip.id, { hookText: 'KEEP HOOK', zoomMode: 'slow-push' });
      const keptRes = await autoEditExistingClip(dirtyClip.id, { keepAdvancedEdits: true });
      assert.equal(keptRes.clip.hookText, 'KEEP HOOK');
      assert.equal(keptRes.clip.zoomMode, 'slow-push');
    } finally {
      updateLocalSettings({ ollamaUrl: 'http://127.0.0.1:19999', ollamaModel: '' });
      mockOllama.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        mockOllama.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  test('Fix #10: Final Check warns (never passes) on unmeasurable loudness/blackdetect or wrong codec, and checks silence-trimmed speech offset', async (t) => {
    const adapter = new LocalCliMediaProcessorAdapter();
    const cleanCheckUnavailable = await runLayer1DeterministicChecks({
      ffmpegPath: 'nonexistent-ffmpeg-binary',
      exportedFilePath: path.join(TEST_OUT_DIR, 'does_not_exist.mp4'),
      expectedDurationSeconds: 5,
      loudnessNormalizeEnabled: true,
      captionsEnabled: true,
    });
    assert.equal(cleanCheckUnavailable.passed, false);
    assert.ok(cleanCheckUnavailable.checks.some((c) => c.status === 'warn'));

    if (!(await hasFfmpeg())) {
      t.skip('ffmpeg not found on PATH — skipping FFmpeg Layer 1 codec/silence-trim tests');
      return;
    }

    // Wrong audio codec (mp3 instead of aac) must trigger resolution_streams warning
    const wrongCodecPath = path.join(TEST_ROOT, 'wrong_audio_codec.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=#224466:s=1080x1920:d=2.0:r=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2.0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'libmp3lame', '-b:a', '128k',
      wrongCodecPath,
    ]).catch(async () => {
      // Fallback if libmp3lame isn't compiled in FFmpeg build: use mpeg4 video + aac
      await execFileAsync('ffmpeg', [
        '-y',
        '-f', 'lavfi', '-i', 'color=c=#224466:s=1080x1920:d=2.0:r=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2.0',
        '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k',
        wrongCodecPath,
      ]);
    });
    const wrongCodecQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: wrongCodecPath,
      requireAudioStream: true,
    });
    assert.equal(wrongCodecQa.passed, false);
    assert.ok(wrongCodecQa.checks.some((c) => c.id === 'resolution_streams' && c.status === 'warn'));

    // Unmeasurable loudness (zero-amplitude silent audio stream triggers -inf LUFS / NaN parse edge or failure)
    const silentAudioMp4 = path.join(TEST_ROOT, 'anull_loudness.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=#224466:s=1080x1920:d=1.2:r=30',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1.2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      silentAudioMp4,
    ]);
    const loudWarnQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: silentAudioMp4,
      expectedDurationSeconds: 1.2,
      loudnessNormalizeEnabled: true,
      requireAudioStream: true,
    });
    const loudItem = loudWarnQa.checks.find((c) => c.id === 'loudness_range');
    assert.equal(loudItem?.status, 'warn', `Unmeasurable loudness must emit warn, got ${JSON.stringify(loudItem)}`);

    // Silence-trimmed clip stores plannedDurationSeconds separately from probed exportedDurationSeconds
    // and remaps firstSpeechOffsetSeconds earlier when leading silence is removed.
    const leadSilenceSrc = path.join(TEST_ROOT, 'lead_silence_for_qa.mp4');
    await createSplitColorVideo('ffmpeg', leadSilenceSrc, {
      durationSec: 5.5,
      gapAtSec: [0.0, 2.5],
      withAudio: true,
    });
    const trimmedExp = await adapter.exportVerticalClip({
      inputPath: leadSilenceSrc,
      outputFileName: 'trimmed_manifest_qa.mp4',
      startSeconds: 0,
      endSeconds: 5.5,
      captionsEnabled: true,
      captionStyle: 'bold-bottom',
      transcriptText: 'After the silence speech starts cleanly.',
      words: [
        { word: 'After', start: 2.6, end: 2.9 },
        { word: 'the', start: 2.95, end: 3.15 },
        { word: 'silence', start: 3.2, end: 3.6 },
        { word: 'speech', start: 3.65, end: 4.0 },
        { word: 'starts', start: 4.05, end: 4.4 },
        { word: 'cleanly.', start: 4.45, end: 4.9 },
      ],
      cropFocus: 'center',
      cropFocusX: 0.5,
      trimSilence: true,
      loudnessNormalize: true,
    });
    const trimManifest = trimmedExp.manifest!;
    assert.ok(trimManifest.plannedDurationSeconds !== undefined && trimManifest.plannedDurationSeconds < 4.5);
    assert.ok(
      typeof trimManifest.firstSpeechOffsetSeconds === 'number' && trimManifest.firstSpeechOffsetSeconds < 0.8,
      `Expected leading-silence-trimmed firstSpeechOffsetSeconds < 0.8s, got ${trimManifest.firstSpeechOffsetSeconds}`
    );

    const postTrimAutoQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: trimmedExp.outputPath,
      captionsEnabled: true,
      hasSpeech: true,
      requireAudioStream: true,
    });
    assert.equal(postTrimAutoQa.passed, true, `Silence-trimmed QA should pass using manifest plannedDurationSeconds: ${JSON.stringify(postTrimAutoQa.checks)}`);

    const postTrimExplicitQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: trimmedExp.outputPath,
      expectedDurationSeconds: trimManifest.plannedDurationSeconds,
      firstSpeechOffsetSeconds: trimManifest.firstSpeechOffsetSeconds,
      captionsEnabled: true,
      hasSpeech: true,
      requireAudioStream: true,
    });
    assert.equal(postTrimExplicitQa.passed, true, `Silence-trimmed QA with explicit expectedDurationSeconds must pass: ${JSON.stringify(postTrimExplicitQa.checks)}`);
    assert.ok(
      postTrimExplicitQa.checks.some((c) => c.id === 'duration_match' && c.status === 'pass') &&
        postTrimExplicitQa.checks.some((c) => c.id === 'subtitles_sync' && c.status === 'pass')
    );

    // Cleanup #3: Truncating an exported MP4 by 2s must cause duration_match to warn EVEN WITHOUT expectedDurationSeconds override
    const cleanTruncSrc = path.join(TEST_ROOT, 'clean_trunc_fixture.mp4');
    await createSplitColorVideo('ffmpeg', cleanTruncSrc, {
      durationSec: 7.0,
      withAudio: true,
    });
    const truncatedClipPath = path.join(TEST_OUT_DIR, 'truncated_check_src.mp4');
    const truncExp = await adapter.exportVerticalClip({
      inputPath: cleanTruncSrc,
      outputFileName: 'truncated_check_src.mp4',
      startSeconds: 0.5,
      endSeconds: 6.5,
      captionsEnabled: true,
      captionStyle: 'bold-bottom',
      transcriptText: 'Watch every frame stay accurate across the cut.',
      cropFocus: 'center',
      cropFocusX: 0.5,
      trimSilence: false,
      loudnessNormalize: true,
    });
    assert.equal(truncExp.manifest?.plannedDurationSeconds, 6.0);
    const shortTruncTmp = path.join(TEST_ROOT, 'truncated_4s.mp4');
    await execFileAsync('ffmpeg', ['-y', '-i', truncatedClipPath, '-t', '4.0', '-c', 'copy', shortTruncTmp]);
    fs.renameSync(shortTruncTmp, truncatedClipPath);

    const truncatedQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: truncatedClipPath,
      captionsEnabled: true,
      hasSpeech: true,
      requireAudioStream: true,
    });
    assert.equal(truncatedQa.passed, false, 'Truncated MP4 must fail deterministic duration check');
    assert.ok(
      truncatedQa.checks.some((c) => c.id === 'duration_match' && c.status === 'warn'),
      `Expected duration_match warn on truncated MP4, got ${JSON.stringify(truncatedQa.checks)}`
    );
  });

  test('Cleanup #1: Auto-Find enforces strict campaign length bounds before & after snapping and never lowers minimum for short videos', async () => {
    const strictCamp = createCampaign({
      name: 'Strict 25-45s Campaign',
      link: 'https://whop.com/strict-bounds',
      payPer1kViews: 2,
      budget: 1000,
      allowedPlatforms: ['TikTok'],
      deadline: '2027-03-01',
      sourceFootageLink: '',
      status: 'active',
      rules: [{ ruleText: 'Clips must be 25-45 seconds', isRequired: true }],
    });

    // Helper to poll background auto-find job cleanly
    const waitForJob = async (jobId: string) => {
      for (let i = 0; i < 200; i++) {
        const j = getAutoFindJob(jobId);
        if (j && j.status !== 'running') return j;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for auto-find job ${jobId}`);
    };

    // 1. Short video with only 8s/12s moments under 25-45s campaign -> 0 candidates + explanatory note
    const shortVid = createSourceVideo({
      campaignId: strictCamp.id,
      fileName: 'short_only.mp4',
      filePath: '',
      durationSeconds: 16,
      width: 1920,
      height: 1080,
      fps: 30,
      adapterMode: 'mock',
    });
    saveSourceVideoTranscript(
      shortVid.id,
      [
        { id: 's1', startSeconds: 1, endSeconds: 9, title: 'Too short 8s', transcript: 'Only eight seconds of speech here.', confidence: 0.9 },
      ],
      'cpu',
      'mock'
    );
    const shortJob = await waitForJob(
      startAutoFindJob({ videoId: shortVid.id, campaignId: strictCamp.id, videoType: 'talking' }).jobId
    );
    assert.equal(shortJob.status, 'completed');
    assert.equal(shortJob.candidates.length, 0, 'Short video must return ZERO below-min candidates');
    assert.ok(
      shortJob.notes.includes('No moments met the campaign length of 25-45s'),
      `Expected explanatory note for zero candidates, got: ${shortJob.notes}`
    );

    // 2. Unit test exact minimum kept vs 0.1s below rejected (with padding = 0.0 -> set transcript units accordingly)
    // With padding (-0.4s start, +0.35s end, capped at duration), exact 25.0s span passes and 24.9s span fails
    const exactUnit = [{ startSeconds: 10.4, endSeconds: 34.65, text: 'Watch why this exact twenty five second clip hits hard.' }]; // 10.0 -> 35.0 = 25.0s
    const exactWins = buildTranscriptWindows(exactUnit, 120, ['strict'], 25, 45);
    assert.equal(exactWins.length, 1);
    assert.equal(exactWins[0].startSeconds, 10.0);
    assert.equal(exactWins[0].endSeconds, 35.0);

    const underByPointOneUnit = [{ startSeconds: 10.4, endSeconds: 34.55, text: 'Watch why this 24.9s clip must be rejected cleanly.' }]; // 10.0 -> 34.9 = 24.9s
    const underWins = buildTranscriptWindows(underByPointOneUnit, 120, ['strict'], 25, 45);
    assert.equal(underWins.length, 0, 'Candidate 0.1s under campaign minimum (24.9s) must be rejected');

    // 3. Full pipeline job where snapping cannot push a kept candidate below minimum and keeps >=25.0s candidate
    const mixedVid = createSourceVideo({
      campaignId: strictCamp.id,
      fileName: 'mixed_lengths.mp4',
      filePath: '',
      durationSeconds: 150,
      width: 1920,
      height: 1080,
      fps: 30,
      adapterMode: 'mock',
    });
    saveSourceVideoTranscript(
      mixedVid.id,
      [
        { id: 'short', startSeconds: 2.0, endSeconds: 18.0, title: 'Too short 16s', transcript: 'Isolated 16s segment.', confidence: 0.9 },
        { id: 'exact', startSeconds: 50.4, endSeconds: 74.65, title: 'Exact 25s', transcript: 'Watch why this full twenty five second argument changes everything you thought you knew.', confidence: 0.95 },
      ],
      'cpu',
      'mock'
    );
    const mixedJob = await waitForJob(
      startAutoFindJob({ videoId: mixedVid.id, campaignId: strictCamp.id, videoType: 'talking' }).jobId
    );
    assert.equal(mixedJob.status, 'completed');
    assert.ok(mixedJob.candidates.length >= 1, `Expected valid >=25s candidate, got ${mixedJob.notes}`);
    for (const c of mixedJob.candidates) {
      const len = Math.round((c.endSeconds - c.startSeconds) * 100) / 100;
      assert.ok(len >= 25 && len <= 45, `Returned candidate length ${len}s violated 25-45s hard limits`);
    }
  });

  test('Cleanup #5 & #6: Honest mock probe metadata, dead export removal, and honest appAssistant side effects', async () => {
    // Mock probe without hints must mark isEstimated: true and return nulls (not 60fps / 1920x1080 / 180s)
    const mockAdapter = new MockMediaProcessorAdapter();
    const unhintedProbe = await mockAdapter.probeVideo('mystery_vod.mp4');
    assert.equal(unhintedProbe.adapter, 'mock');
    assert.equal(unhintedProbe.isEstimated, true);
    assert.equal(unhintedProbe.durationSeconds, null);
    assert.equal(unhintedProbe.width, null);
    assert.equal(unhintedProbe.height, null);
    assert.equal(unhintedProbe.fps, null);

    // Hint values are preserved while staying flagged isEstimated: true
    const hintedProbe = await mockAdapter.probeVideo('browser_vod.mp4', {
      durationSeconds: 74.2,
      width: 1280,
      height: 720,
    });
    assert.equal(hintedProbe.isEstimated, true);
    assert.equal(hintedProbe.durationSeconds, 74);
    assert.equal(hintedProbe.width, 1280);
    assert.equal(hintedProbe.height, 720);
    assert.equal(hintedProbe.fps, null);

    // Mock clip must never flow into real finalCheck
    const mockQa = await runPostExportFinalCheck({
      exportedFilePath: 'D:\\fake\\mock.mp4',
      expectedDurationSeconds: 12,
    });
    assert.equal(mockQa.checked, false);
    assert.equal(mockQa.layer2Status, 'skipped_preview');

    // Dead export autoSuggestBestClips must be removed from ollamaAi.ts
    assert.equal('autoSuggestBestClips' in ollamaAiMod, false, 'Dead autoSuggestBestClips export must be removed');

    // appAssistant starting auto_find_clips must report mutated: true and startedJob
    const camp = createCampaign({
      name: 'Assistant AutoFind Camp',
      link: 'https://whop.com/asst',
      payPer1kViews: 1,
      budget: 500,
      allowedPlatforms: ['TikTok'],
      deadline: '2027-04-01',
      sourceFootageLink: '',
      status: 'active',
      rules: [{ ruleText: 'Clips 25-45s', isRequired: true }],
    });
    const vid = createSourceVideo({
      campaignId: camp.id,
      fileName: 'assistant_vid.mp4',
      filePath: '',
      durationSeconds: 0,
      width: 0,
      height: 0,
      fps: 0,
      adapterMode: 'mock',
    });
    const exec = await executeAssistantAction(
      { tool: 'auto_find_clips', args: { campaign: camp.name } },
      [camp],
      camp.id
    );
    assert.equal(exec.log.ok, true);
    assert.equal(exec.mutated, true, 'auto_find_clips must report mutated: true');
    assert.ok(exec.startedJob?.jobId && exec.startedJob.videoId === vid.id, 'auto_find_clips must report startedJob');
    for (let i = 0; i < 200; i++) {
      const started = getAutoFindJob(exec.startedJob.jobId);
      if (started && started.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 25));
    }
  });

  test('Items 4, 5, 12, 23 & 24: Over-24 valid scanning, zero-AI label, mock transcript safety, candidate edit clamping & snapping min boundaries', async () => {
    const waitForJob = async (jobId: string) => {
      for (let i = 0; i < 200; i++) {
        const j = getAutoFindJob(jobId);
        if (j && j.status !== 'running') return j;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for auto-find job ${jobId}`);
    };

    // Item 4: More than 24 top-ranked windows fail min length after snapping, followed by valid lower-ranked ones
    const poolWithManyBadTop = [
      ...Array.from({ length: 28 }, (_, i) => ({
        id: `top_${i}`,
        startSeconds: i * 35 + 1.0,
        endSeconds: i * 35 + 26.0,
        score: 100 - i,
        scoreIsEstimated: true,
        transcriptText: `Top noisy segment ${i}`,
        hook: `Top ${i}`,
        title: `Top ${i}`,
        reason: 'Test top',
        loudnessDb: null,
        source: 'transcript' as const,
      })),
      {
        id: 'lower_1',
        startSeconds: 1200,
        endSeconds: 1230,
        score: 5,
        scoreIsEstimated: true,
        transcriptText: 'Lower-ranked genuine thirty second clip.',
        hook: 'Lower genuine moment',
        title: 'Lower genuine moment',
        reason: 'Valid lower 1',
        loudnessDb: null,
        source: 'transcript' as const,
      },
      {
        id: 'lower_2',
        startSeconds: 1250,
        endSeconds: 1282,
        score: 4,
        scoreIsEstimated: true,
        transcriptText: 'Second lower-ranked genuine thirty two second clip.',
        hook: 'Second lower moment',
        title: 'Second lower moment',
        reason: 'Valid lower 2',
        loudnessDb: null,
        source: 'transcript' as const,
      },
    ];
    const wordsShrinkingTop28: TranscriptWordTiming[] = [
      ...Array.from({ length: 28 }, (_, i) => [
        { word: 'Short', start: i * 35 + 1.5, end: i * 35 + 2.0 },
        { word: 'Span', start: i * 35 + 23.0, end: i * 35 + 24.4 },
      ]).flat(),
      { word: 'Valid', start: 1200.2, end: 1200.8 },
      { word: 'One', start: 1228.5, end: 1229.6 },
      { word: 'Valid', start: 1250.2, end: 1250.8 },
      { word: 'Two', start: 1280.5, end: 1281.8 },
    ];
    const snappedValidPool = await snapAndFilterAutoFindCandidates({
      baseCandidates: poolWithManyBadTop,
      totalDuration: 1400,
      segments: [
        {
          id: 'all_seg',
          startSeconds: 0,
          endSeconds: 1400,
          title: 'All',
          transcript: 'All speech',
          confidence: 0.9,
          words: wordsShrinkingTop28,
        },
      ],
      ffmpegPath: 'nonexistent-ffmpeg',
      inputPath: '',
      minDurationSeconds: 25,
      maxDurationSeconds: 45,
    });
    assert.equal(snappedValidPool.length, 2, 'Scanner must look past 28 snapped-invalid top candidates to find lower valid ones');
    assert.equal(snappedValidPool[0].title, 'Lower genuine moment');
    assert.equal(snappedValidPool[1].title, 'Second lower moment');

    // Item 24: Direct unit test — candidate shrunk below campaign minimum by boundary snapping is rejected;
    // candidate stretched to exact campaign minimum at a word boundary passes.
    const snapShrinkWords: TranscriptWordTiming[] = [
      { word: 'InnerStart', start: 12.5, end: 13.0 },
      { word: 'InnerEnd', start: 35.0, end: 36.2 },
    ];
    const shrunk = await refineClipBoundaries({
      startSeconds: 10.0,
      endSeconds: 36.5,
      sourceDuration: 120,
      words: snapShrinkWords,
      ffmpegPath: 'nonexistent-ffmpeg',
      inputPath: '',
      minDurationSeconds: 25,
      maxDurationSeconds: 45,
    });
    assert.ok(shrunk.endSeconds - shrunk.startSeconds < 25, 'Shrunk snapped span must measure < 25s');
    const rejectedAfterSnap = await snapAndFilterAutoFindCandidates({
      baseCandidates: [
        {
          id: 'shrink_1',
          startSeconds: 10.0,
          endSeconds: 36.5,
          score: 10,
          scoreIsEstimated: true,
          transcriptText: 'InnerStart ... InnerEnd',
          hook: 'Shrinks under min',
          title: 'Shrinks under min',
          reason: 'Test shrink',
          loudnessDb: null,
          source: 'transcript',
        },
      ],
      totalDuration: 120,
      segments: [
        {
          id: 's_shrink',
          startSeconds: 10,
          endSeconds: 40,
          title: 'S',
          transcript: 'InnerStart InnerEnd',
          confidence: 0.9,
          words: snapShrinkWords,
        },
      ],
      ffmpegPath: 'nonexistent-ffmpeg',
      inputPath: '',
      minDurationSeconds: 25,
      maxDurationSeconds: 45,
    });
    assert.equal(rejectedAfterSnap.length, 0, 'Candidate shrunk below campaign minimum by snapping must be rejected');

    const stretchWords: TranscriptWordTiming[] = [
      { word: 'PrevGuard', start: 9.4, end: 9.95 },
      { word: 'Begin', start: 10.0, end: 10.6 },
      { word: 'Middle', start: 20.0, end: 20.5 },
      { word: 'Finish', start: 34.4, end: 35.0 },
      { word: 'NextGuard', start: 35.02, end: 35.6 },
    ];
    const stretched = await refineClipBoundaries({
      startSeconds: 10.2,
      endSeconds: 34.8, // 24.6s raw -> overlaps >=50% of both Begin and Finish, stretches out to [10.0, 35.0] = exact 25.0s
      sourceDuration: 120,
      words: stretchWords,
      ffmpegPath: 'nonexistent-ffmpeg',
      inputPath: '',
      minDurationSeconds: 25,
      maxDurationSeconds: 45,
    });
    assert.equal(stretched.startSeconds, 10.0);
    assert.equal(stretched.endSeconds, 35.0);
    assert.ok(stretched.endSeconds - stretched.startSeconds >= 25.0, `Expected word-boundary stretch >= 25s, got ${stretched.endSeconds - stretched.startSeconds}`);
    const keptAfterStretch = await snapAndFilterAutoFindCandidates({
      baseCandidates: [
        {
          id: 'stretch_1',
          startSeconds: 10.2,
          endSeconds: 34.8,
          score: 10,
          scoreIsEstimated: true,
          transcriptText: 'Begin Middle Finish',
          hook: 'Stretches to exact min',
          title: 'Stretches to exact min',
          reason: 'Test stretch',
          loudnessDb: null,
          source: 'transcript',
        },
      ],
      totalDuration: 120,
      segments: [
        {
          id: 's_stretch',
          startSeconds: 9,
          endSeconds: 36,
          title: 'St',
          transcript: 'Begin Middle Finish',
          confidence: 0.9,
          words: stretchWords,
        },
      ],
      ffmpegPath: 'nonexistent-ffmpeg',
      inputPath: '',
      minDurationSeconds: 25,
      maxDurationSeconds: 45,
    });
    assert.equal(keptAfterStretch.length, 1, 'Candidate stretched to >= minimum on word boundary must be kept');

    // Item 5: MockTranscriberAdapter unknown duration returns isMock: true & segments: []
    const mockTx = new MockTranscriberAdapter();
    const mockUnknownRes = await mockTx.transcribeAndSuggestSegments({
      audioOrVideoPath: 'mystery.mp4',
      model: 'small',
      preferredDevice: 'auto',
      durationHintSeconds: undefined,
    });
    assert.equal(mockUnknownRes.isMock, true);
    assert.deepEqual(mockUnknownRes.segments, []);
    const mockKnownRes = await mockTx.transcribeAndSuggestSegments({
      audioOrVideoPath: 'known.mp4',
      model: 'small',
      preferredDevice: 'auto',
      durationHintSeconds: 90,
    });
    assert.equal(mockKnownRes.isMock, true);
    assert.ok(mockKnownRes.segments.length > 0 && mockKnownRes.segments.every((s) => s.isMock === true));

    const mockCamp = createCampaign({
      name: 'Mock Refusal & AI Zero Camp',
      link: 'https://whop.com/mock-refusal',
      payPer1kViews: 2,
      budget: 500,
      allowedPlatforms: ['TikTok'],
      deadline: '2027-01-01',
      sourceFootageLink: '',
      status: 'active',
      rules: [{ ruleText: 'Clips 25-45s', isRequired: true }],
    });
    const mockVid = createSourceVideo({
      campaignId: mockCamp.id,
      fileName: 'mock_vid.mp4',
      filePath: '',
      durationSeconds: 90,
      width: 1280,
      height: 720,
      fps: null,
      adapterMode: 'mock',
    });
    const savedMockVid = saveSourceVideoTranscript(
      mockVid.id,
      mockKnownRes.segments,
      'mock',
      'mock',
      undefined,
      true
    );
    assert.equal(savedMockVid?.transcriptIsMock, true);

    const mockJob = await waitForJob(
      startAutoFindJob({ videoId: mockVid.id, campaignId: mockCamp.id, videoType: 'talking' }).jobId
    );
    assert.equal(mockJob.status, 'completed');
    assert.equal(mockJob.isPreviewOnly, true);
    assert.deepEqual(mockJob.candidates, [], 'Mock transcript must never produce real auto-find candidates');
    assert.ok(mockJob.notes.toLowerCase().includes('mock'));

    await assert.rejects(
      () =>
        autoEditFromCandidate({
          videoId: mockVid.id,
          campaignId: mockCamp.id,
          startSeconds: 5,
          endSeconds: 35,
          transcriptText: 'Mock invented text',
          title: 'Mock attempt',
        }),
      /mock transcript \(preview only\)/i
    );

    // Item 23: Zero-result AI scoring keeps usedAi=true and explanatory note
    const realVidShortMoments = createSourceVideo({
      campaignId: mockCamp.id,
      fileName: 'ai_zero_vid.mp4',
      filePath: '',
      durationSeconds: 70,
      width: 1920,
      height: 1080,
      fps: 30,
      adapterMode: 'local',
    });
    saveSourceVideoTranscript(
      realVidShortMoments.id,
      [
        {
          id: 'ai_snap_intro',
          startSeconds: 0,
          endSeconds: 20.82,
          title: 'Intro',
          transcript: 'First intro line.',
          confidence: 0.9,
          words: [
            { word: 'First', start: 0.0, end: 0.4 },
            { word: 'intro', start: 10.0, end: 10.4 },
            { word: 'line.', start: 20.0, end: 20.82 },
          ],
        },
        {
          id: 'ai_snap_shrink_1',
          startSeconds: 20.85,
          endSeconds: 45.25, // padded window is 20.45..45.60 (25.15s >= 25s) so AI scores it, then prevWord guard snaps start to >=20.85 (24.7s < 25s)
          title: 'Raw 24.4s + pad 25.15s',
          transcript: 'Wait right now.',
          confidence: 0.9,
          words: [
            { word: 'Wait', start: 20.85, end: 21.25 },
            { word: 'right', start: 33.0, end: 33.4 },
            { word: 'now.', start: 44.85, end: 45.25 },
          ],
        },
        {
          id: 'ai_snap_outro',
          startSeconds: 45.7,
          endSeconds: 66.5,
          title: 'Outro',
          transcript: 'Next ending line.',
          confidence: 0.9,
          words: [
            { word: 'Next', start: 45.7, end: 46.1 },
            { word: 'ending', start: 55.0, end: 55.4 },
            { word: 'line.', start: 66.0, end: 66.5 },
          ],
        },
      ],
      'cpu',
      'local',
      undefined,
      false
    );
    const mockAiServer = http.createServer((req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }));
        return;
      }
      if (req.url === '/api/show') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ capabilities: ['completion'] }));
        return;
      }
      if (req.url === '/api/chat') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                videoType: 'talking',
                picks: [{ id: 0, score: 9.1, reason: 'Compelling hook.', hook: 'AI Hook' }],
              }),
            },
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockAiServer.listen(0, '127.0.0.1', () => resolve()));
    const aiAddr = mockAiServer.address();
    assert.ok(aiAddr && typeof aiAddr === 'object');
    updateLocalSettings({ ollamaUrl: `http://127.0.0.1:${aiAddr.port}`, ollamaModel: 'llama3.2:latest' });
    try {
      const zeroAiJob = await waitForJob(
        startAutoFindJob({ videoId: realVidShortMoments.id, campaignId: mockCamp.id, videoType: 'talking' }).jobId
      );
      assert.equal(zeroAiJob.candidates.length, 0);
      assert.equal(zeroAiJob.usedAi, true, 'usedAi must remain true when AI scoring ran and nothing met bounds');
      assert.ok(zeroAiJob.notes.includes('AI scoring ran'), `Expected AI-ran zero note, got: ${zeroAiJob.notes}`);
    } finally {
      updateLocalSettings({ ollamaUrl: 'http://127.0.0.1:19999', ollamaModel: '' });
      mockAiServer.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => mockAiServer.close((err) => (err ? reject(err) : resolve())));
    }

    // Item 12: Candidate edit window cap with unknown vs known duration
    const clampedUnknown = clampCandidateEditWindow({
      currentStart: 10,
      currentEnd: 40,
      patchEnd: 500,
      sourceDuration: null,
      campaignMaxSeconds: 45,
    });
    assert.equal(clampedUnknown.endSeconds, 55, 'Unknown duration must cap at start + campaignMaxSeconds (55s), never 600s');
    const clampedKnown = clampCandidateEditWindow({
      currentStart: 10,
      currentEnd: 30,
      patchEnd: 80,
      sourceDuration: 42,
      campaignMaxSeconds: 45,
    });
    assert.equal(clampedKnown.endSeconds, 42, 'Known source duration caps candidate end at min(sourceDuration, start + max)');
  });

  test('Items 6, 7, 14, 15, 20 & 22: Missing duration warning, legacy manifest handling, subtitle early/late bounds, manifestSaveError surfacing, and clean public/', async (t) => {
    // Item 20: Zero markdown docs anywhere under public/
    const publicDir = path.resolve('public');
    if (fs.existsSync(publicDir)) {
      const walkMd = (dir: string): string[] => {
        const out: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) out.push(...walkMd(full));
          else if (entry.name.toLowerCase().endsWith('.md')) out.push(full);
        }
        return out;
      };
      assert.deepEqual(walkMd(publicDir), [], 'public/ must contain zero internal markdown documents');
    }

    if (!(await hasFfmpeg())) {
      t.skip('ffmpeg not found on PATH — skipping Layer 1 legacy/subtitle/manifest route tests');
      return;
    }

    const baseSrc = path.join(TEST_ROOT, 'item6_7_22_src.mp4');
    await createSplitColorVideo('ffmpeg', baseSrc, { durationSec: 5.0, withAudio: true });
    const adapter = new LocalCliMediaProcessorAdapter();
    const exp = await adapter.exportVerticalClip({
      inputPath: baseSrc,
      outputFileName: 'item6_7_22_clip.mp4',
      startSeconds: 0,
      endSeconds: 4.0,
      captionsEnabled: true,
      captionStyle: 'bold-bottom',
      transcriptText: 'Watch every frame right here.',
      words: [
        { word: 'Watch', start: 1.5, end: 1.9 },
        { word: 'every', start: 2.0, end: 2.4 },
        { word: 'frame', start: 2.5, end: 3.0 },
        { word: 'here.', start: 3.1, end: 3.8 },
      ],
      cropFocus: 'center',
      cropFocusX: 0.5,
      trimSilence: false,
      loudnessNormalize: true,
    });

    // Item 6: Missing expectedDurationSeconds (no manifest file) emits explicit warn, NEVER silent pass
    const noManifestPath = path.join(TEST_OUT_DIR, 'item6_no_manifest.mp4');
    fs.copyFileSync(exp.outputPath, noManifestPath);
    const missingExpectationQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: noManifestPath,
      captionsEnabled: false,
      loudnessNormalizeEnabled: true,
      requireAudioStream: true,
    });
    const durCheck6 = missingExpectationQa.checks.find((c) => c.id === 'duration_match');
    assert.equal(durCheck6?.status, 'warn');
    assert.ok(durCheck6?.detail.includes('Expected clip duration is missing'));

    // Item 7: Legacy manifest missing plannedDurationSeconds when trimSilence=true emits explicit legacy warn
    const legacyManifestPath = path.join(TEST_OUT_DIR, 'item6_no_manifest.export.json');
    fs.writeFileSync(
      legacyManifestPath,
      JSON.stringify({
        sourceFileName: 'item6_7_22_src.mp4',
        sourceStartSeconds: 0,
        sourceEndSeconds: 6.5,
        captionsEnabled: false,
        captionStyle: 'bold-bottom',
        cropFocus: 'center',
        cropFocusX: 0.5,
        layoutMode: 'single',
        advancedEdits: {
          trimSilence: true,
          zoomMode: 'none',
          keyMomentZoom: false,
          keyMomentSlowMo: 0.75,
          keyMomentStart: 1,
          keyMomentEnd: 3,
          hookText: '',
          splitScreen: false,
          logoOverlay: false,
          requiredOverlayText: '',
        },
        loudnessNormalization: { enabled: true, applied: true, targetLufs: -14, targetTruePeakDbTp: -1.5, lra: 11 },
        encoder: {
          videoCodec: 'libx264',
          crf: 20,
          preset: 'fast',
          pixFmt: 'yuv420p',
          audioCodec: 'aac',
          audioBitrate: '160k',
          sampleRate: 48000,
          channels: 2,
        },
        resolution: '1080x1920',
        fps: 30,
        exportedDurationSeconds: 4.0,
        exportedAt: new Date().toISOString(),
        appVersion: '1.0.0',
      }),
      'utf8'
    );
    const legacyQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: noManifestPath,
      captionsEnabled: false,
      loudnessNormalizeEnabled: true,
      requireAudioStream: true,
    });
    const legacyDurCheck = legacyQa.checks.find((c) => c.id === 'duration_match');
    assert.equal(legacyDurCheck?.status, 'warn');
    assert.ok(legacyDurCheck?.detail.includes('Legacy manifest missing plannedDurationSeconds'));

    // Item 22: Early subtitle check (>1.0s before firstSpeechOffsetSeconds) & late subtitle check (>2.0s)
    const srtPath = exp.srtPath!;
    fs.writeFileSync(srtPath, '1\n00:00:00,100 --> 00:00:01,200\nToo early\n', 'utf8');
    const earlyQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: exp.outputPath,
      expectedDurationSeconds: 4.0,
      firstSpeechOffsetSeconds: 1.5, // 0.1s is 1.4s early (> 1.0s tolerance)
      captionsEnabled: true,
      hasSpeech: true,
      requireAudioStream: true,
    });
    const earlySub = earlyQa.checks.find((c) => c.id === 'subtitles_sync');
    assert.equal(earlySub?.status, 'warn');
    assert.ok(earlySub?.detail.includes('before first spoken word'));

    fs.writeFileSync(srtPath, '1\n00:00:03,700 --> 00:00:04,000\nToo late\n', 'utf8');
    const lateQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: exp.outputPath,
      expectedDurationSeconds: 4.0,
      firstSpeechOffsetSeconds: 1.0, // 3.7s is 2.7s late (> 2.0s tolerance)
      captionsEnabled: true,
      hasSpeech: true,
      requireAudioStream: true,
    });
    const lateSub = lateQa.checks.find((c) => c.id === 'subtitles_sync');
    assert.equal(lateSub?.status, 'warn');
    assert.ok(lateSub?.detail.includes('lags >2s behind first spoken word'));

    // Item 14 & 15: Manifest write failure on /api/clips/:id/final-check is surfaced cleanly (manifestSaved=false + error)
    const routeCamp = createCampaign({
      name: 'Manifest Error Surface Camp',
      link: 'https://whop.com/merr',
      payPer1kViews: 1,
      budget: 500,
      allowedPlatforms: ['TikTok'],
      deadline: '2027-01-01',
      sourceFootageLink: '',
      status: 'active',
      rules: [],
    });
    const routeClip = createClip({
      campaignId: routeCamp.id,
      title: 'Manifest Collision Clip',
      sourceFileName: 'base.mp4',
      sourceFilePath: baseSrc,
      sourceDuration: 5.0,
      startSeconds: 0,
      endSeconds: 4.0,
      transcriptText: 'Watch every frame right here.',
      cropFocus: 'center',
      cropFocusX: 0.5,
      loudnessNormalize: true,
    });
    markClipExported(routeClip.id, exp.outputPath, 'local', 'Exported for manifest failure test');

    // Replace .export.json with a non-empty directory so renameSync fails with EISDIR/ENOTEMPTY even under root
    const targetManifestPath = exp.manifestPath!;
    const savedManifestJson = fs.readFileSync(targetManifestPath, 'utf8');
    fs.unlinkSync(targetManifestPath);
    fs.mkdirSync(targetManifestPath, { recursive: true });
    fs.writeFileSync(path.join(targetManifestPath, 'lock_blocker.txt'), 'block rename');

    const httpServer = http.createServer(createApp({ localOnly: true }));
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const srvAddr = httpServer.address();
    assert.ok(srvAddr && typeof srvAddr === 'object');
    try {
      const res = await fetch(`http://127.0.0.1:${srvAddr.port}/api/clips/${routeClip.id}/final-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { finalCheck: { manifestSaved?: boolean; manifestSaveError?: string } };
      assert.equal(body.finalCheck.manifestSaved, false, 'Failed manifest update must surface manifestSaved=false');
      assert.ok(body.finalCheck.manifestSaveError && body.finalCheck.manifestSaveError.length > 0);
      const leftoverTmps = fs
        .readdirSync(TEST_OUT_DIR)
        .filter((f) => f.includes('item6_7_22_clip.export.json') && f.endsWith('.tmp'));
      assert.deepEqual(leftoverTmps, [], `Manifest save failure leaked temp files: ${JSON.stringify(leftoverTmps)}`);
    } finally {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => httpServer.close((err) => (err ? reject(err) : resolve())));
      fs.rmSync(targetManifestPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.writeFileSync(targetManifestPath, savedManifestJson, 'utf8');
    }

    // Fail-open guard: omitting loudnessNormalizeEnabled when no manifest exists must STILL run loudness_range verification
    if (fs.existsSync(legacyManifestPath)) {
      fs.unlinkSync(legacyManifestPath);
    }
    const omittedLoudnessQa = await runLayer1DeterministicChecks({
      ffmpegPath: 'ffmpeg',
      exportedFilePath: noManifestPath,
      expectedDurationSeconds: 4.0,
      captionsEnabled: false,
      requireAudioStream: true,
    });
    const loudCheck = omittedLoudnessQa.checks.find((c) => c.id === 'loudness_range');
    assert.ok(loudCheck, 'loudness_range check must always execute when loudnessNormalizeEnabled is omitted');
    assert.equal(loudCheck?.status, 'pass');
    assert.ok(loudCheck?.detail.includes('Loudness setting omitted'));
  });

  test('Remaining Fixes Guard: Mock transcript blocks manual publish/export/pack/queue & HTTP clip routes enforce campaign caps', async () => {
    const capCamp = createCampaign({
      name: 'HTTP Caps & Mock Guard Camp',
      link: 'https://whop.com/caps',
      payPer1kViews: 3,
      budget: 1000,
      allowedPlatforms: ['TikTok'],
      deadline: '2027-06-01',
      sourceFootageLink: '',
      status: 'active',
      rules: [{ ruleText: 'Clips must be 15-45 seconds', isRequired: true }],
    });

    const mockVid = createSourceVideo({
      campaignId: capCamp.id,
      fileName: 'mock_guard.mp4',
      filePath: '',
      durationSeconds: null,
      width: null,
      height: null,
      fps: null,
      adapterMode: 'mock',
    });
    saveSourceVideoTranscript(mockVid.id, [], 'mock', 'mock', undefined, true);

    const realVidNullDur = createSourceVideo({
      campaignId: capCamp.id,
      fileName: 'real_unknown_dur.mp4',
      filePath: '',
      durationSeconds: null,
      width: 1920,
      height: 1080,
      fps: 30,
      adapterMode: 'local',
    });
    saveSourceVideoTranscript(
      realVidNullDur.id,
      [
        {
          id: 'r_seg_1',
          startSeconds: 5,
          endSeconds: 40,
          title: 'Real seg',
          transcript: 'Real transcript words for testing.',
          confidence: 0.92,
        },
      ],
      'cpu',
      'local',
      undefined,
      false
    );

    const realVidKnownDur = createSourceVideo({
      campaignId: capCamp.id,
      fileName: 'real_short_dur.mp4',
      filePath: '',
      durationSeconds: 32,
      width: 1920,
      height: 1080,
      fps: 30,
      adapterMode: 'local',
    });
    saveSourceVideoTranscript(realVidKnownDur.id, [], 'cpu', 'local', undefined, false);

    // 1. Mock transcript manual clip draft created via DB is tagged transcriptIsMock=true and blocked from ready/export/pack/queue
    const manualMockClip = createClip({
      campaignId: capCamp.id,
      sourceVideoId: mockVid.id,
      title: 'Manual Mock Clip',
      sourceFileName: mockVid.fileName,
      sourceFilePath: '',
      sourceDuration: null,
      startSeconds: 0,
      endSeconds: 30,
      transcriptText: 'Mock preview text',
      cropFocus: 'center',
      loudnessNormalize: true,
    });
    assert.equal(manualMockClip.transcriptIsMock, true);
    assert.throws(
      () => updateClip(manualMockClip.id, { status: 'ready' }),
      new RegExp(MOCK_TRANSCRIPT_BLOCK_ERROR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    );
    assert.throws(
      () => markClipExported(manualMockClip.id, path.join(TEST_OUT_DIR, 'never.mp4'), 'local', 'blocked'),
      /Mock transcript/i
    );
    assert.throws(
      () =>
        createPublishQueueItem({
          clipId: manualMockClip.id,
          title: manualMockClip.title,
          caption: 'cap',
          hashtags: '#whop',
          platform: 'TikTok',
          plannedDate: '2027-01-01',
        }),
      /Mock transcript/i
    );
    await assert.rejects(() => autoEditExistingClip(manualMockClip.id), /Mock transcript/i);
    assert.throws(() => buildPostingPackForClips([manualMockClip], capCamp), /Mock transcript/i);

    // Legacy mock publish queue item still blocked on approval/posting
    const seededLegacyClip = createClip({
      campaignId: capCamp.id,
      sourceVideoId: realVidKnownDur.id,
      title: 'Legacy Queue Mock Guard',
      sourceFileName: realVidKnownDur.fileName,
      sourceFilePath: '',
      sourceDuration: 32,
      startSeconds: 0,
      endSeconds: 20,
      transcriptText: 'Will be linked to mock queue item',
      cropFocus: 'center',
      loudnessNormalize: true,
    });
    const queuedItem = createPublishQueueItem({
      clipId: seededLegacyClip.id,
      title: 'Queued then flagged mock',
      caption: 'cap',
      hashtags: '',
      platform: 'TikTok',
      plannedDate: '2027-01-01',
    });
    // Simulate a legacy row whose clip was later linked to a mock transcript
    getDb().prepare('UPDATE clips SET transcript_is_mock = 1 WHERE id = ?').run(seededLegacyClip.id);
    assert.throws(() => setPublishQueueApproval(queuedItem.id, true), /Mock transcript/i);
    assert.throws(
      () => markPublishQueueItemPosted(queuedItem.id, 'https://tiktok.com/@x/video/1'),
      /Mock transcript/i
    );

    // autoEditFromCandidate clamps unknown sourceDuration cleanly instead of letting 600s through
    const cappedAutoEdit = await autoEditFromCandidate({
      videoId: realVidNullDur.id,
      campaignId: capCamp.id,
      startSeconds: 100,
      endSeconds: 600,
      transcriptText: 'Real transcript words for testing.',
      title: 'Capped Unknown AutoEdit',
    });
    assert.equal(cappedAutoEdit.clip.endSeconds - cappedAutoEdit.clip.startSeconds, 45);
    assert.equal(cappedAutoEdit.clip.endSeconds, 145);

    // 2. Live HTTP route tests for mock blocking and server-side edit caps
    const httpServer = http.createServer(createApp({ localOnly: true }));
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const srvAddr = httpServer.address();
    assert.ok(srvAddr && typeof srvAddr === 'object');
    const baseUrl = `http://127.0.0.1:${srvAddr.port}`;
    try {
      // HTTP mock-transcript blocks
      const expRes = await fetch(`${baseUrl}/api/clips/${manualMockClip.id}/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(expRes.status, 400);

      const packRes = await fetch(`${baseUrl}/api/clips/posting-pack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clipIds: [manualMockClip.id] }),
      });
      assert.equal(packRes.status, 400);

      const qRes = await fetch(`${baseUrl}/api/publish-queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clipId: manualMockClip.id,
          title: 'Mock queue fail',
          caption: 'c',
          hashtags: '',
          platform: 'TikTok',
          plannedDate: '2027-01-01',
        }),
      });
      assert.equal(qRes.status, 400);

      const statusRes = await fetch(`${baseUrl}/api/clips/${manualMockClip.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'ready' }),
      });
      assert.equal(statusRes.status, 400);

      // HTTP POST /api/clips caps 600s endSeconds to start + 45 (campaignMaxSeconds) when sourceDuration is null
      const createUnknownRes = await fetch(`${baseUrl}/api/clips`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          campaignId: capCamp.id,
          sourceVideoId: realVidNullDur.id,
          title: 'HTTP Unknown Duration Cap',
          sourceFileName: realVidNullDur.fileName,
          sourceDuration: null,
          startSeconds: 100,
          endSeconds: 600,
          cropFocus: 'center',
        }),
      });
      assert.equal(createUnknownRes.status, 201);
      const { clip: createdUnknown } = (await createUnknownRes.json()) as {
        clip: { id: string; startSeconds: number; endSeconds: number };
      };
      assert.equal(createdUnknown.startSeconds, 100);
      assert.equal(createdUnknown.endSeconds, 145);

      // HTTP PUT /api/clips/:id caps patched endSeconds to start + 45
      const putUnknownRes = await fetch(`${baseUrl}/api/clips/${createdUnknown.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startSeconds: 50, endSeconds: 500 }),
      });
      assert.equal(putUnknownRes.status, 200);
      const { clip: updatedUnknown } = (await putUnknownRes.json()) as {
        clip: { startSeconds: number; endSeconds: number };
      };
      assert.equal(updatedUnknown.startSeconds, 50);
      assert.equal(updatedUnknown.endSeconds, 95);

      // HTTP POST /api/clips with known sourceDuration=32 caps at sourceDuration (min(32, 0 + 45))
      const createKnownRes = await fetch(`${baseUrl}/api/clips`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          campaignId: capCamp.id,
          sourceVideoId: realVidKnownDur.id,
          title: 'HTTP Known Duration Cap',
          sourceFileName: realVidKnownDur.fileName,
          sourceDuration: 32,
          startSeconds: 5,
          endSeconds: 600,
          cropFocus: 'center',
        }),
      });
      assert.equal(createKnownRes.status, 201);
      const { clip: createdKnown } = (await createKnownRes.json()) as {
        clip: { startSeconds: number; endSeconds: number };
      };
      assert.equal(createdKnown.startSeconds, 5);
      assert.equal(createdKnown.endSeconds, 32);

      // HTTP POST /api/clips/snap-boundary enforces campaign max cap even with unknown duration
      const snapRes = await fetch(`${baseUrl}/api/clips/snap-boundary`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          campaignId: capCamp.id,
          videoId: realVidNullDur.id,
          startSeconds: 100,
          endSeconds: 600,
          sourceDuration: null,
        }),
      });
      assert.equal(snapRes.status, 200);
      const { snapped } = (await snapRes.json()) as { snapped: { startSeconds: number; endSeconds: number } };
      assert.ok(
        snapped.endSeconds - snapped.startSeconds <= 45,
        `Snap boundary must enforce 45s campaign max, got ${snapped.startSeconds}..${snapped.endSeconds}`
      );
    } finally {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => httpServer.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
