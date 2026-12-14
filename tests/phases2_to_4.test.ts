import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import type { Campaign, ExportManifest, TranscriptWordTiming } from '../src/types/clipper.ts';

const execFileAsync = promisify(execFile);

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'whop-clipper-p2to4-'));
const TEST_DATA_DIR = path.join(TEST_ROOT, 'data');
const TEST_OUT_DIR = path.join(TEST_ROOT, 'exports');
fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
fs.mkdirSync(TEST_OUT_DIR, { recursive: true });

process.env.WHOP_CLIPPER_DATA_DIR = TEST_DATA_DIR;

const {
  closeDb,
  createCampaign,
  createClip,
  createSourceVideo,
  listClips,
  updateSourceVideoTerms,
} = await import('../server/db.ts');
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
const { parseKeepRanges, timeTranscriptWords } = await import('../server/media/timing.ts');
const { buildExportBaseName } = await import('../server/media/naming.ts');
const {
  applyCorrectionsDictionary,
  applyTranscriptCorrections,
  extractCampaignGlossary,
  parseCampaignLengthBounds,
} = await import('../server/integrations/autoEditService.ts');
const { evaluateEditorialCandidate } = await import('../server/integrations/autoFindService.ts');
const { refineClipBoundaries } = await import('../server/integrations/boundaryService.ts');
const {
  runLayer1DeterministicChecks,
  runPostExportFinalCheck,
} = await import('../server/integrations/finalCheckService.ts');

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
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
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

  test('Phase 3: Length bounds default 25-45s, editorial scoring favors complete openers/closers, and boundary snapping avoids cutting words & trims dead black', async () => {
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

  test('Phase 3: Continuous cropFocusX shifts FFmpeg crop accurately, 3-frame preview renders, and silence guardrails protect pacing', async () => {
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

  test('Phase 4: Layer 1 deterministic checks run offline, verify technical QA, and flag issues without mutating settings', async () => {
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

  test('Regression Fixture (Dune 6:56 multi-moment plan -> 6 approved Clean Edit 9:16 exports -> Layer 1 QA pass)', async () => {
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
});
