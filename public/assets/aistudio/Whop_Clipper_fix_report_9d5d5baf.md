# Whop Clipper fix report

Base commit: `9096c2b` of `Dice-e/Whop_Clipper`, 12 Dec 2026

## Instructions for Google AI Studio

Apply the diff at the end of this file to the project exactly as written.

- `server/media/timing.ts` is a new file. Create it.
- Don't refactor, rename or restyle anything else.
- Keep the hosted preview working: when `APP_URL` or `K_SERVICE` is set, the server must still listen on `0.0.0.0`.
- If any part of the diff doesn't match the current code, stop and say which part. Don't guess.
- When you're done, run `npm run lint` and `npm run build`.

## What was fixed

| Problem | Fix | Files |
|---|---|---|
| "Trim silence" cut audio only, so sound and picture drifted apart | Finds the pauses first, then cuts the same spans from video and audio | `localCliAdapter.ts`, `timing.ts` |
| Burned-in captions were spread evenly instead of following speech | Uses Whisper's word timestamps, including after trimming and after transcript edits | `localCliAdapter.ts`, `timing.ts`, `interfaces.ts`, `server.ts` |
| Editing a campaign unticked every clip's checklist | Updates existing rules in place and deletes only removed ones | `db.ts` |
| Whop sync could save a total reward as the per-1,000-views rate, and overwrote manual edits | Uses only the real per-1,000 rate; existing campaigns keep local edits | `whopApi.ts` |
| `npm run dev` was reachable by anyone on the same network | Listens on `127.0.0.1` unless hosted, or `HOST` is set | `server.ts` |
| A malicious website could reach the local API (DNS rebinding) | In local mode, rejects requests not addressed to localhost | `server.ts`, `security.ts` |

## Behaviour changes

- A new campaign imported from Whop with no per-1,000 rate gets 0, and the sync message asks you to set it.
- On an existing campaign, sync updates only the pay rate, budget and status, and only when Whop sends them.
- A trimmed clip is exported at 24, 25, 30, 50 or 60 fps, whichever is closest to the source.
- To open the dev server to other devices on purpose, set `HOST=0.0.0.0`.

## Test results

Run on Linux with FFmpeg and generated test videos:

- Type check and production build passed.
- Trimmed export: video and audio both 11.9s, with flashes and beeps still lined up.
- Captions appeared on the expected words in sampled frames.
- Rule ticks survived a campaign edit and a simulated Whop sync.
- Local mode: localhost was accepted, another hostname got 403, and the network address refused the connection.
- With `APP_URL` set: the server stayed reachable over the network.

## Not tested or not changed

- Not tested: Windows, the `.exe`, real Whisper output, the real Whop API (its response was simulated) and the actual AI Studio preview.
- The caption preview in Clip Studio still spreads words evenly. Only the exported video follows speech.
- Ticks already lost and wrong pay rates already saved are not repaired. Check your existing campaigns.
- Whop sync still uses the total reward amount as the budget if no budget is sent.
- `npm audit` warnings were left alone.

## Diff

```diff
diff --git a/server.ts b/server.ts
index 1538592..9a6b177 100644
--- a/server.ts
+++ b/server.ts
@@ -51,7 +51,7 @@ import {
 } from './server/integrations/ollamaAi.ts';
 import { inspectWhopCampaignUrl, syncWhopApiCampaigns } from './server/integrations/whopApi.ts';
 import { getMediaServices } from './server/media/index.ts';
-import { isLoopbackRemoteAddress, isValidOverlayImageExtension } from './server/security.ts';
+import { isLoopbackHostHeader, isLoopbackRemoteAddress, isValidOverlayImageExtension } from './server/security.ts';
 import { getPublicLocalSettings, updateLocalSettings } from './server/settings.ts';
 import {
   ALL_PLATFORMS,
@@ -73,8 +73,19 @@ const execFileAsync = promisify(execFile);
 
 dotenv.config();
 
-export function createApp() {
+export function createApp(options: { localOnly?: boolean } = {}) {
   const app = express();
+
+  // DNS rebinding guard: a hostile domain pointed at 127.0.0.1 still sends its own Host header.
+  if (options.localOnly) {
+    app.use((req, res, next) => {
+      if (!isLoopbackHostHeader(req.headers.host)) {
+        res.status(403).json({ error: 'Whop Clipper only answers requests addressed to localhost.' });
+        return;
+      }
+      next();
+    });
+  }
   app.use(express.json({ limit: '16mb' }));
 
   // Embedded desktop loopback guard: reject external LAN/WAN peers when running inside Electron
@@ -670,6 +681,9 @@ export function createApp() {
         captionsEnabled: clip.captionsEnabled,
         captionStyle: clip.captionStyle,
         transcriptText: clip.transcriptText,
+        words: clip.sourceVideoId
+          ? (getSourceVideoById(clip.sourceVideoId)?.segments.flatMap((s) => s.words ?? []) ?? [])
+          : [],
         cropFocus: clip.cropFocus,
         trimSilence: clip.trimSilence,
         hookText: clip.hookText,
@@ -1288,9 +1302,11 @@ export interface StartedServer {
 }
 
 export async function startServer(options: StartServerOptions = {}): Promise<StartedServer> {
-  const app = createApp();
   const requestedPort = options.port ?? Number(process.env.PORT || 3000);
-  const host = options.host ?? '0.0.0.0';
+  // Private by default. Hosted previews (AI Studio / Cloud Run) must listen on all interfaces.
+  const isHostedPreview = Boolean(process.env.K_SERVICE) || /^https?:\/\//.test(process.env.APP_URL || '');
+  const host = options.host ?? (process.env.HOST?.trim() || (isHostedPreview ? '0.0.0.0' : '127.0.0.1'));
+  const app = createApp({ localOnly: ['127.0.0.1', 'localhost', '::1'].includes(host) });
   const isProd = options.mode ? options.mode === 'production' : process.env.NODE_ENV === 'production';
 
   if (!isProd) {
diff --git a/server/db.ts b/server/db.ts
index cd240cf..bb41cc6 100644
--- a/server/db.ts
+++ b/server/db.ts
@@ -636,7 +636,11 @@ export function updateCampaign(id: string, input: CampaignInput): Campaign | nul
     WHERE id = ?
   `);
 
-  const deleteRulesStmt = db.prepare('DELETE FROM campaign_rules WHERE campaign_id = ?');
+  const listRulesStmt = db.prepare('SELECT id, rule_text FROM campaign_rules WHERE campaign_id = ?');
+  const deleteRuleStmt = db.prepare('DELETE FROM campaign_rules WHERE id = ?');
+  const updateRuleStmt = db.prepare(
+    'UPDATE campaign_rules SET rule_text = ?, is_required = ?, sort_order = ? WHERE id = ?'
+  );
   const insertRuleStmt = db.prepare(`
     INSERT INTO campaign_rules (id, campaign_id, rule_text, is_required, sort_order)
     VALUES (?, ?, ?, ?, ?)
@@ -662,17 +666,31 @@ export function updateCampaign(id: string, input: CampaignInput): Campaign | nul
       id
     );
 
-    deleteRulesStmt.run(id);
+    // Keep existing rule rows: deleting one cascades to every clip's checklist tick.
+    const unused = new Map(
+      (listRulesStmt.all(id) as unknown as Array<{ id: string; rule_text: string }>).map((r) => [r.id, r.rule_text])
+    );
+    // Match by id first, then by identical text (imports send no ids).
+    const keptIds = input.rules.map((rule) => (rule.id && unused.delete(rule.id) ? rule.id : null));
     input.rules.forEach((rule, index) => {
-      const ruleId = rule.id && rule.id.startsWith('rule_') ? rule.id : `rule_${crypto.randomUUID().slice(0, 10)}`;
-      insertRuleStmt.run(
-        ruleId,
-        id,
-        rule.ruleText,
-        rule.isRequired ? 1 : 0,
-        index
-      );
+      let ruleId = keptIds[index];
+      if (!ruleId) {
+        ruleId = [...unused].find(([, text]) => text === rule.ruleText)?.[0] ?? null;
+        if (ruleId) unused.delete(ruleId);
+      }
+      if (ruleId) {
+        updateRuleStmt.run(rule.ruleText, rule.isRequired ? 1 : 0, index, ruleId);
+      } else {
+        insertRuleStmt.run(
+          `rule_${crypto.randomUUID().slice(0, 10)}`,
+          id,
+          rule.ruleText,
+          rule.isRequired ? 1 : 0,
+          index
+        );
+      }
     });
+    for (const staleId of unused.keys()) deleteRuleStmt.run(staleId);
 
     if (input.materials !== undefined) {
       deleteMaterialsStmt.run(id);
diff --git a/server/integrations/whopApi.ts b/server/integrations/whopApi.ts
index 0017be4..c8ce322 100644
--- a/server/integrations/whopApi.ts
+++ b/server/integrations/whopApi.ts
@@ -291,6 +291,7 @@ export async function syncWhopApiCampaigns(): Promise<WhopApiSyncResult> {
     const defaultDeadline = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
     let importedCount = 0;
     let updatedCount = 0;
+    let missingRateCount = 0;
 
     for (const item of remoteItems) {
       const name = String(item.title || item.name || '').trim().slice(0, 120);
@@ -306,7 +307,7 @@ export async function syncWhopApiCampaigns(): Promise<WhopApiSyncResult> {
       );
       const payPer1kViews = Math.max(
         0,
-        Number(item.pay_per_1k_views ?? item.net_reward_amount ?? item.gross_reward_amount ?? 0) || 0
+        Number(item.pay_per_1k_views ?? 0) || 0
       );
 
       const rulesList = Array.isArray(item.rules)
@@ -331,11 +332,23 @@ export async function syncWhopApiCampaigns(): Promise<WhopApiSyncResult> {
         (c) => (link !== 'https://whop.com' && c.link === link) || c.name.toLowerCase() === name.toLowerCase()
       );
       if (match) {
-        updateCampaign(match.id, input);
+        // Keep local edits. Only take the values Whop actually reports.
+        updateCampaign(match.id, {
+          name: match.name,
+          link: match.link,
+          allowedPlatforms: match.allowedPlatforms,
+          deadline: match.deadline,
+          sourceFootageLink: match.sourceFootageLink,
+          rules: match.rules,
+          payPer1kViews: payPer1kViews || match.payPer1kViews,
+          budget: budget || match.budget,
+          status: item.status ? input.status : match.status,
+        });
         updatedCount += 1;
       } else {
         createCampaign(input);
         importedCount += 1;
+        if (!payPer1kViews) missingRateCount += 1;
       }
     }
 
@@ -344,7 +357,7 @@ export async function syncWhopApiCampaigns(): Promise<WhopApiSyncResult> {
       importedCount,
       updatedCount,
       accountLabel,
-      notes: `Synced ${importedCount} new and ${updatedCount} existing campaigns from Whop API (${accountLabel}).`,
+      notes: `Synced ${importedCount} new and ${updatedCount} existing campaigns from Whop API (${accountLabel}).${missingRateCount ? ` ${missingRateCount} new campaign(s) have no pay rate from Whop, so set it manually.` : ''}`,
     };
   } catch (err) {
     return {
diff --git a/server/media/interfaces.ts b/server/media/interfaces.ts
index 2eebbb7..66ce586 100644
--- a/server/media/interfaces.ts
+++ b/server/media/interfaces.ts
@@ -3,6 +3,7 @@ import type {
   CropFocus,
   DownloadFootageResult,
   MediaProbeResult,
+  TranscriptWordTiming,
   TranscriptionPreviewResult,
   VideoLayoutMode,
   VideoZoomMode,
@@ -25,6 +26,8 @@ export interface ExportVerticalClipOptions {
   captionsEnabled: boolean;
   captionStyle: CaptionStyle;
   transcriptText: string;
+  /** Whisper word timings of the source video, in source seconds. */
+  words?: TranscriptWordTiming[];
   cropFocus?: CropFocus;
   trimSilence?: boolean;
   hookText?: string;
diff --git a/server/media/localCliAdapter.ts b/server/media/localCliAdapter.ts
index 830c59e..2d77c21 100644
--- a/server/media/localCliAdapter.ts
+++ b/server/media/localCliAdapter.ts
@@ -14,6 +14,13 @@ import type {
 } from '../../src/types/clipper.ts';
 import { assertSafePublicMediaUrl } from '../security.ts';
 import { readRawLocalSettings } from '../settings.ts';
+import {
+  parseKeepRanges,
+  remapWords,
+  selectExpression,
+  timeTranscriptWords,
+  type KeepRange,
+} from './timing.ts';
 import type {
   ExportVerticalClipOptions,
   ExportVerticalClipResult,
@@ -34,23 +41,34 @@ function formatSrtTimestamp(seconds: number): string {
   return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
 }
 
-function buildSrtFromTranscript(transcript: string, durationSeconds: number): string {
-  const words = transcript.trim().split(/\s+/).filter(Boolean);
-  if (words.length === 0) return '';
-
-  const chunkSize = 5;
-  const chunks: string[] = [];
-  for (let i = 0; i < words.length; i += chunkSize) {
-    chunks.push(words.slice(i, i + chunkSize).join(' '));
+function chunkWords(words: TranscriptWordTiming[], size: number) {
+  const chunks: TranscriptWordTiming[][] = [];
+  let current: TranscriptWordTiming[] = [];
+  for (const word of words) {
+    const previous = current[current.length - 1];
+    // Start a new caption when it is full or the speaker pauses.
+    if (current.length === size || (previous && word.start - previous.end > 0.6)) {
+      chunks.push(current);
+      current = [];
+    }
+    current.push(word);
   }
+  if (current.length) chunks.push(current);
 
-  const slotDuration = Math.max(0.8, durationSeconds / chunks.length);
-  return chunks
-    .map((line, index) => {
-      const start = index * slotDuration;
-      const end = Math.min(durationSeconds, (index + 1) * slotDuration);
-      return `${index + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${line}\n`;
-    })
+  return chunks.map((chunk, i) => {
+    const start = chunk[0].start;
+    const nextStart = chunks[i + 1]?.[0].start ?? Infinity;
+    const end = Math.max(start + 0.1, Math.min(nextStart, chunk[chunk.length - 1].end + 0.3));
+    return { words: chunk, start, end };
+  });
+}
+
+function buildSrt(words: TranscriptWordTiming[]): string {
+  return chunkWords(words, 5)
+    .map(
+      (c, i) =>
+        `${i + 1}\n${formatSrtTimestamp(c.start)} --> ${formatSrtTimestamp(c.end)}\n${c.words.map((w) => w.word).join(' ')}\n`
+    )
     .join('\n');
 }
 
@@ -67,17 +85,9 @@ function escapeAssText(text: string): string {
   return text.replace(/\\/g, '\\\\').replace(/\{/g, '(').replace(/\}/g, ')');
 }
 
-function buildWordHighlightAss(transcript: string, durationSeconds: number): string {
-  const words = transcript.trim().split(/\s+/).filter(Boolean);
+function buildWordHighlightAss(words: TranscriptWordTiming[]): string {
   if (words.length === 0) return '';
 
-  const chunkSize = 4;
-  const chunks: string[][] = [];
-  for (let i = 0; i < words.length; i += chunkSize) {
-    chunks.push(words.slice(i, i + chunkSize));
-  }
-
-  const slotDuration = Math.max(0.8, durationSeconds / chunks.length);
   const header = [
     '[Script Info]',
     'ScriptType: v4.00+',
@@ -92,15 +102,15 @@ function buildWordHighlightAss(transcript: string, durationSeconds: number): str
     'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
   ];
 
-  const events = chunks.map((chunkWords, idx) => {
-    const start = idx * slotDuration;
-    const end = Math.min(durationSeconds, (idx + 1) * slotDuration);
-    const totalCs = Math.max(10, Math.round((end - start) * 100));
-    const perWordCs = Math.max(5, Math.floor(totalCs / chunkWords.length));
-    const karaokeLine = chunkWords
-      .map((w) => `{\\kf${perWordCs}}${escapeAssText(w)}`)
+  const events = chunkWords(words, 4).map((c) => {
+    const karaokeLine = c.words
+      .map((w, i) => {
+        // Highlight each word until the next one begins.
+        const until = c.words[i + 1]?.start ?? c.end;
+        return `{\\kf${Math.max(1, Math.round((until - w.start) * 100))}}${escapeAssText(w.word)}`;
+      })
       .join(' ');
-    return `Dialogue: 0,${formatAssTimestamp(start)},${formatAssTimestamp(end)},WordHighlight,,0,0,0,,${karaokeLine}`;
+    return `Dialogue: 0,${formatAssTimestamp(c.start)},${formatAssTimestamp(c.end)},WordHighlight,,0,0,0,,${karaokeLine}`;
   });
 
   return [...header, ...events].join('\n');
@@ -267,7 +277,23 @@ export class LocalCliMediaProcessorAdapter implements MediaProcessorAdapter {
 
     const outputPath = resolveInsideDir(settings.outputDir, options.outputFileName);
     const baseName = path.parse(options.outputFileName).name;
-    const duration = Math.max(1, options.endSeconds - options.startSeconds);
+    let duration = Math.max(1, options.endSeconds - options.startSeconds);
+
+    let words = timeTranscriptWords(
+      options.transcriptText,
+      options.words ?? [],
+      options.startSeconds,
+      options.endSeconds
+    );
+
+    // Silence trimming cuts video and audio together, then moves captions to match.
+    const trim = options.trimSilence
+      ? await this.findKeepRanges(settings.ffmpegPath, resolvedInput, options.startSeconds, options.endSeconds)
+      : null;
+    if (trim) {
+      words = remapWords(words, trim.keeps);
+      duration = trim.keeps.reduce((total, k) => total + k.end - k.start, 0);
+    }
 
     const tempFilesToCleanup: string[] = [];
     const postFilters: string[] = [];
@@ -291,7 +317,7 @@ export class LocalCliMediaProcessorAdapter implements MediaProcessorAdapter {
     let hasSubtitles = false;
     if (options.captionsEnabled && options.transcriptText.trim().length > 0) {
       if (options.captionStyle === 'word-highlight') {
-        const assContent = buildWordHighlightAss(options.transcriptText, duration);
+        const assContent = buildWordHighlightAss(words);
         if (assContent) {
           const tempAssPath = resolveInsideDir(settings.outputDir, `${baseName}.ass`);
           fs.writeFileSync(tempAssPath, assContent, 'utf8');
@@ -300,7 +326,7 @@ export class LocalCliMediaProcessorAdapter implements MediaProcessorAdapter {
           hasSubtitles = true;
         }
       } else {
-        const srtContent = buildSrtFromTranscript(options.transcriptText, duration);
+        const srtContent = buildSrt(words);
         if (srtContent) {
           const tempSrtPath = resolveInsideDir(settings.outputDir, `${baseName}.srt`);
           fs.writeFileSync(tempSrtPath, srtContent, 'utf8');
@@ -331,48 +357,45 @@ export class LocalCliMediaProcessorAdapter implements MediaProcessorAdapter {
 
     const isSplitScreen = options.layoutMode === 'split-screen';
     const postChain = postFilters.length > 0 ? `,${postFilters.join(',')}` : '';
+    const graphParts: string[] = [];
+    let videoIn = '[0:v]';
+
+    if (trim) {
+      const keep = selectExpression(trim.keeps, trim.fps);
+      graphParts.push(
+        `[0:v]fps=${trim.fps},select='${keep}',setpts=N/${trim.fps}/TB[vtrim]`,
+        // One audio block per video frame, so both streams drop exactly the same spans.
+        `[0:a]aresample=48000,asetnsamples=n=${48000 / trim.fps}:p=0,aselect='${keep}',asetpts=N/SR/TB[aout]`
+      );
+      videoIn = '[vtrim]';
+    }
 
-    if (isSplitScreen || validOverlay) {
-      const graphParts: string[] = [];
-
-      if (isSplitScreen) {
-        graphParts.push(
-          `[0:v]split=2[vtop][vbot]`,
-          `[vtop]scale=1080:960:force_original_aspect_ratio=increase,${getCropFilter(options.cropFocus, 960)}[top]`,
-          `[vbot]scale=1080:960:force_original_aspect_ratio=increase,crop=1080:960:(iw-1080)/2:(ih-960)/2[bot]`,
-          `[top][bot]vstack=inputs=2${postChain}[vbase]`
-        );
-      } else {
-        graphParts.push(
-          `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,${getCropFilter(options.cropFocus, 1920)}${postChain}[vbase]`
-        );
-      }
-
-      if (validOverlay) {
-        graphParts.push(
-          `[1:v]scale=160:-1[logo]`,
-          `[vbase][logo]overlay=x=W-w-44:y=60[vout]`
-        );
-      }
-
-      const finalLabel = validOverlay ? '[vout]' : '[vbase]';
-      args.push('-filter_complex', graphParts.join(';'), '-map', finalLabel, '-map', '0:a?');
+    if (isSplitScreen) {
+      graphParts.push(
+        `${videoIn}split=2[vtop][vbot]`,
+        `[vtop]scale=1080:960:force_original_aspect_ratio=increase,${getCropFilter(options.cropFocus, 960)}[top]`,
+        `[vbot]scale=1080:960:force_original_aspect_ratio=increase,crop=1080:960:(iw-1080)/2:(ih-960)/2[bot]`,
+        `[top][bot]vstack=inputs=2${postChain}[vbase]`
+      );
     } else {
-      const singleChain = [
-        'scale=1080:1920:force_original_aspect_ratio=increase',
-        getCropFilter(options.cropFocus, 1920),
-        ...postFilters,
-      ];
-      args.push('-vf', singleChain.join(','));
+      graphParts.push(
+        `${videoIn}scale=1080:1920:force_original_aspect_ratio=increase,${getCropFilter(options.cropFocus, 1920)}${postChain}[vbase]`
+      );
     }
 
-    args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '20');
-
-    if (options.trimSilence) {
-      args.push('-af', 'silenceremove=stop_periods=-1:stop_duration=0.45:stop_threshold=-38dB');
+    if (validOverlay) {
+      graphParts.push(`[1:v]scale=160:-1[logo]`, `[vbase][logo]overlay=x=W-w-44:y=60[vout]`);
     }
 
-    args.push('-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', outputPath);
+    args.push(
+      '-filter_complex', graphParts.join(';'),
+      '-map', validOverlay ? '[vout]' : '[vbase]',
+      '-map', trim ? '[aout]' : '0:a?',
+      '-c:v', 'libx264', '-preset', 'fast', '-crf', '20',
+      '-c:a', 'aac', '-b:a', '160k',
+      '-movflags', '+faststart',
+      outputPath
+    );
 
     try {
       await execFileAsync(settings.ffmpegPath, args, { maxBuffer: 20 * 1024 * 1024 });
@@ -392,7 +415,7 @@ export class LocalCliMediaProcessorAdapter implements MediaProcessorAdapter {
       wrappedHook ? 'hook banner' : '',
       hasSubtitles ? `${options.captionStyle} captions` : '',
       validOverlay ? 'logo overlay' : '',
-      options.trimSilence ? 'silence-trimmed' : '',
+      trim ? 'silence-trimmed' : '',
     ].filter(Boolean);
 
     return {
@@ -403,6 +426,41 @@ export class LocalCliMediaProcessorAdapter implements MediaProcessorAdapter {
     };
   }
 
+  /** Returns null when there is nothing to trim (no audio, no pauses, or all silent). */
+  private async findKeepRanges(
+    ffmpegPath: string,
+    input: string,
+    startSeconds: number,
+    endSeconds: number
+  ): Promise<{ keeps: KeepRange[]; fps: number } | null> {
+    const probe = await this.probeVideo(input);
+    const ffprobeBinary = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
+    const { stdout: audio } = await execFileAsync(ffprobeBinary, [
+      '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', input,
+    ]);
+    if (!audio.trim()) return null;
+
+    // Frame rates that divide 48 kHz audio into whole samples.
+    const fps = [24, 25, 30, 50, 60].reduce((best, rate) =>
+      Math.abs(rate - probe.fps) < Math.abs(best - probe.fps) ? rate : best
+    );
+    const { stderr } = await execFileAsync(
+      ffmpegPath,
+      [
+        '-hide_banner', '-nostats',
+        '-ss', String(startSeconds), '-to', String(endSeconds), '-i', input,
+        '-vn', '-af', 'silencedetect=noise=-38dB:d=0.45', '-f', 'null', '-',
+      ],
+      { maxBuffer: 20 * 1024 * 1024 }
+    );
+
+    const clipEnd = Math.min(endSeconds, probe.durationSeconds || endSeconds);
+    const duration = Math.max(1, clipEnd - startSeconds);
+    const keeps = parseKeepRanges(stderr, duration, fps);
+    const kept = keeps.reduce((total, k) => total + k.end - k.start, 0);
+    return kept >= 1 && kept < duration - 0.1 ? { keeps, fps } : null;
+  }
+
   async downloadFootage(url: string): Promise<DownloadFootageResult> {
     const parsed = await assertSafePublicMediaUrl(url, true);
 
diff --git a/server/media/timing.ts b/server/media/timing.ts
new file mode 100644
index 0000000..fb6942f
--- /dev/null
+++ b/server/media/timing.ts
@@ -0,0 +1,127 @@
+import type { TranscriptWordTiming } from '../../src/types/clipper.ts';
+
+/** A span of the clip that survives silence trimming, in seconds from clip start. */
+export interface KeepRange {
+  start: number;
+  end: number;
+}
+
+const normalize = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
+
+function spreadEvenly(tokens: string[], duration: number): TranscriptWordTiming[] {
+  const slot = duration / tokens.length;
+  return tokens.map((word, i) => ({ word, start: i * slot, end: (i + 1) * slot }));
+}
+
+/**
+ * Times each word of the (possibly user-edited) clip transcript using the Whisper
+ * word timestamps of the source video. Returns times in seconds from clip start.
+ * Falls back to an even spread when there are no usable timestamps.
+ */
+export function timeTranscriptWords(
+  transcript: string,
+  sourceWords: TranscriptWordTiming[],
+  clipStart: number,
+  clipEnd: number
+): TranscriptWordTiming[] {
+  const tokens = transcript.trim().split(/\s+/).filter(Boolean);
+  if (tokens.length === 0) return [];
+  const duration = Math.max(1, clipEnd - clipStart);
+
+  // Look outside the clip too, so transcript text beyond either cut is matched and dropped.
+  const window = sourceWords.filter((w) => w.end > clipStart - 60 && w.start < clipEnd + 60);
+  if (window.length === 0) return spreadEvenly(tokens, duration);
+
+  // Longest common subsequence between transcript tokens and spoken words.
+  const a = tokens.map(normalize);
+  const b = window.map((w) => normalize(w.word));
+  const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
+  for (let i = a.length - 1; i >= 0; i--) {
+    for (let j = b.length - 1; j >= 0; j--) {
+      dp[i][j] = a[i] && a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
+    }
+  }
+  const matched: Array<TranscriptWordTiming | null> = tokens.map(() => null);
+  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
+    if (a[i] && a[i] === b[j] && dp[i][j] === dp[i + 1][j + 1] + 1) {
+      matched[i] = window[j];
+      i++;
+      j++;
+    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
+    else j++;
+  }
+  // A mostly rewritten transcript has nothing reliable to anchor to.
+  if (matched.filter(Boolean).length < tokens.length * 0.3) return spreadEvenly(tokens, duration);
+
+  const timed: TranscriptWordTiming[] = [];
+  for (let i = 0; i < tokens.length; ) {
+    const hit = matched[i];
+    if (hit) {
+      timed.push({ word: tokens[i], start: hit.start - clipStart, end: hit.end - clipStart });
+      i++;
+      continue;
+    }
+    // Share the gap between the neighbouring matches across the unmatched run.
+    let next = i;
+    while (next < tokens.length && !matched[next]) next++;
+    const run = next - i;
+    const after = matched[next];
+    const from = timed.length ? timed[timed.length - 1].end : Math.max(0, (after?.start ?? clipStart) - clipStart - run * 0.35);
+    const to = after ? after.start - clipStart : from + run * 0.35;
+    const slot = Math.max(0.08, (to - from) / run);
+    for (let k = 0; k < run; k++) {
+      timed.push({ word: tokens[i + k], start: from + k * slot, end: from + (k + 1) * slot });
+    }
+    i = next;
+  }
+
+  return timed
+    .filter((w) => w.end > 0 && w.start < duration)
+    .map((w) => ({ word: w.word, start: Math.max(0, w.start), end: Math.min(duration, w.end) }));
+}
+
+/** Turns FFmpeg silencedetect log output into frame-aligned ranges worth keeping. */
+export function parseKeepRanges(
+  log: string,
+  duration: number,
+  fps: number,
+  padding = 0.1
+): KeepRange[] {
+  const starts = [...log.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
+  const ends = [...log.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
+  const snap = (t: number) => Math.round(Math.min(duration, Math.max(0, t)) * fps) / fps;
+
+  const keeps: KeepRange[] = [];
+  let cursor = 0;
+  starts.forEach((silenceStart, i) => {
+    const silenceEnd = ends[i] ?? duration;
+    const cutFrom = silenceStart <= 0.05 ? 0 : snap(silenceStart + padding);
+    const cutTo = silenceEnd >= duration - 0.05 ? snap(duration) : snap(silenceEnd - padding);
+    if (cutTo <= cutFrom) return;
+    if (cutFrom > cursor) keeps.push({ start: cursor, end: cutFrom });
+    cursor = cutTo;
+  });
+  if (snap(duration) > cursor) keeps.push({ start: cursor, end: snap(duration) });
+  return keeps;
+}
+
+/** Moves word timings from the original clip timeline onto the trimmed timeline. */
+export function remapWords(words: TranscriptWordTiming[], keeps: KeepRange[]): TranscriptWordTiming[] {
+  const mapTime = (t: number) =>
+    keeps.reduce((total, k) => total + Math.max(0, Math.min(t, k.end) - k.start), 0);
+  return words.map((w) => {
+    const start = mapTime(w.start);
+    return { word: w.word, start, end: Math.max(start + 0.08, mapTime(w.end)) };
+  });
+}
+
+/** FFmpeg select expression over frame numbers, nested to stay within parser depth limits. */
+export function selectExpression(keeps: KeepRange[], fps: number): string {
+  const terms = keeps.map((k) => `between(n,${Math.round(k.start * fps)},${Math.round(k.end * fps) - 1})`);
+  const sum = (list: string[]): string => {
+    if (list.length === 1) return list[0];
+    const mid = Math.ceil(list.length / 2);
+    return `(${sum(list.slice(0, mid))}+${sum(list.slice(mid))})`;
+  };
+  return sum(terms);
+}
diff --git a/server/security.ts b/server/security.ts
index 865812a..052b643 100644
--- a/server/security.ts
+++ b/server/security.ts
@@ -178,6 +178,10 @@ export function isValidOverlayImageExtension(rawPath: string): boolean {
   return ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp';
 }
 
+export function isLoopbackHostHeader(host?: string): boolean {
+  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test((host || '').trim());
+}
+
 export function isLoopbackRemoteAddress(remoteAddress?: string): boolean {
   if (!remoteAddress) return false;
   const normalized = remoteAddress.trim().toLowerCase().replace(/^::ffff:/, '');
```
