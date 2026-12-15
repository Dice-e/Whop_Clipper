# Whop Clipper — Editing Quality Fix Specification

## Purpose

Improve the editing quality of Dice-e/Whop_Clipper so its exported clips
match this proven clean workflow:

- Multiple vertical 1080×1920 clips from one long video.
- Burned-in subtitles that are large, readable, correctly spelled, and
  timed to the speech.
- Basic clean edits only by default: trim, reframe, subtitle, level audio.
- No unnecessary edits that can ruin a clip: no internal cuts, zooms,
  slow-motion, effects, added music, or hook overlays unless the user or
  the campaign rules explicitly require them.
- A clip plan is shown and approved before rendering.
- Every export is verified before it is called finished.

This document is written to be fed to Google AI Studio or another coding
assistant working on the Whop_Clipper repository. Implement it in phases.
Do not try to do every phase in one change.

## Instruction for the coding assistant

```text
Implement Phase 1 only from this specification.

Rules:
- Do not break existing campaigns, clips, publish queue, earnings, MCP
  tools, or the SQLite database schema unless a migration is included.
- Keep every existing advanced edit available, but make the Clean Edit
  preset the default for new clips.
- Do not add new cloud services or send video/audio anywhere.
- After implementing, run the typecheck and any tests you add.
- Report exactly which files changed, what behavior changed, and how you
  verified subtitle size, loudness, resolution, and duration on a real
  exported clip. Do not claim a clip looks good unless you inspected a
  frame from the exported file.
```

---

## Current state found in the code

Repository reviewed: `main` at commit `43b944a`.

What already works well and should be kept:

- Electron security settings, loopback-only local API, SSRF checks on
  video URLs, executable-path validation, and argument-array process
  invocation instead of a shell.
- Campaigns, rules checklist, publish queue with manual approval, and
  earnings tracking.
- faster-whisper transcription with word timestamps and CUDA-to-CPU
  fallback in `server/media/localCliAdapter.ts`.
- Silence-trim caption remapping in `server/media/timing.ts`.
- Required campaign overlay text, logo overlay, split-screen layout,
  HDR-to-SDR tonemapping, auto-find, key-moment zoom/slow-motion, and
  an Ollama vision final check.

Editing-quality gaps to fix:

1. Exported audio is not loudness-normalized.
2. Caption styles use Arial and small nominal ASS/SRT font sizes, with no
   visual size verification.
3. The temporary SRT used for burn-in is deleted; no subtitle sidecar or
   export manifest is saved beside the MP4.
4. Transcription has no names/jargon prompt, no filler-word prompt, and
   does not store word probabilities.
5. Basic segment suggestions are grouped mechanically and show hardcoded
   confidence values.
6. Silence trimming can remove almost all pause length, which makes
   trailers, gameplay, and music-driven videos feel jumpy.
7. Crop focus is only left, centre, or right, with no pre-export framing
   preview or platform safe-zone overlay.
8. The final check depends on Ollama vision and is skipped entirely when
   Ollama is offline. There is no deterministic technical QA.
9. There are no automated tests for timing, caption chunking, transcript
   correction, or export settings.

---

# Phase 1 — Clean Edit preset, loudness, captions, sidecars

This phase gives the biggest visible quality improvement for the least
risk. Ship it before touching clip selection.

## 1.1 Add a Clean Edit preset and make it the default

Add a preset named **Clean Edit (recommended)** in Clip Studio. Applying
it, and creating any new clip, must default to:

| Setting | Default |
|---|---|
| Layout | Single |
| Crop focus | Centre |
| Captions | Enabled |
| Caption style | Bold Bottom |
| Trim silence | **Off** |
| Zoom mode | None |
| Key-moment zoom | Off |
| Key-moment slow-motion | 1× (off) |
| Hook banner text | Empty |
| Logo/watermark overlay | Empty, unless campaign rules require one |
| Required overlay text | Only from the campaign, never invented |
| Loudness normalization | On, -14 LUFS |
| Export | 1080×1920 MP4 plus `.srt` sidecar |

Put zoom, slow-motion, split-screen, hook banner, and silence trimming
under an **Advanced edits** section. Show a short warning when silence
trimming, zoom, or slow-motion is enabled: "Advanced edit — preview
before exporting. This changes the original pacing/framing."

Acceptance criteria:

- A new clip created from a transcript suggestion exports cleanly with
  no advanced edit enabled.
- Existing saved clips keep their saved settings. Only new clips get
  the new defaults.
- Auto-edit and auto-find must not silently enable zoom, slow-motion,
  hook banners, or silence trimming. They may suggest them, but the
  user must approve.

## 1.2 Normalize exported audio to -14 LUFS

File: `server/media/localCliAdapter.ts`, in
`LocalCliMediaProcessorAdapter.exportVerticalClip`.

Current behavior: mapped audio is encoded directly to AAC 160 kbps with
no loudness processing.

Required behavior:

- Add an audio filter node to the filter graph so every audio path is
  normalized, including the silence-trim path, the key-moment slow-mo
  path, and the plain path.
- Filter: `loudnorm=I=-14:TP=-1.5:LRA=11`, followed by resampling to
  48 kHz stereo, because loudnorm internally upsamples.
- Encode AAC at 160 kbps, 48 kHz, stereo.
- If the source has no decodable audio, export video-only exactly as
  today and say so in the export notes. Never fail the whole export
  because loudnorm has nothing to process.
- Add a user setting to turn loudness normalization off, default on.
  Store it with the clip or in local settings, and record it in the
  export manifest.

Acceptance criteria:

- Export three test clips with quiet, normal, and loud source audio.
- Measure each export with ffmpeg loudnorm analysis.
- Integrated loudness lands between -15.5 and -12.5 LUFS and true peak
  is at or below -1.0 dBTP for every clip.
- Audio and video durations differ by no more than one frame.
- Silence-trimmed and slow-motion exports still pass the same checks.

## 1.3 Rebuild captions as one ASS engine for every style

File: `server/media/localCliAdapter.ts`. Replace the current split
between SRT `force_style` captions and the word-highlight ASS file with
one ASS generator used by all four caption styles.

### Font

- Bundle **Poppins ExtraBold** with the app, including its SIL Open Font
  License file, and pass its folder to ffmpeg with `fontsdir`.
- Fall back to Arial Bold only if the bundled font is missing, and log
  that fallback in the export notes.
- Do not rely on whatever fonts happen to be installed on the user's PC.

### Caption chunking rules

Replace fixed-size word chunking with readability chunking:

- Break at sentence punctuation (`.`, `?`, `!`).
- Break at a pause longer than 0.85 seconds between words.
- Break at a comma once the caption has at least 3 words.
- Break at a maximum of 6 words or 36 characters per caption.
- Merge a trailing chunk of 1 to 2 words into the previous caption if
  the combined caption stays at 7 words or fewer, so no caption is a
  lonely orphan word.
- Balance each caption into at most two lines of similar length.
- Caption start is the first word's start time.
- Caption end is the next caption's start, unless the pause is longer
  than 0.85 seconds, in which case end 0.45 seconds after the last word
  so subtitles disappear during dramatic pauses and action-only beats.
- Escape ASS control characters in caption text. User-edited transcript
  text must never be able to inject ASS override tags.

### Style values at PlayRes 1080×1920

These values were measured on real exported frames. libass scales ASS
font sizes relative to script resolution, and Poppins cap height is much
smaller than its nominal size, so small numbers render far too small.

| Style | Font size | Outline | Alignment | Margins | Colours |
|---|---|---|---|---|---|
| Bold Bottom (default) | 132 | 8, shadow 2 | Bottom centre (2) | L/R 50, V 300 | White text, black outline |
| Word Highlight | 118 | 8, shadow 2 | Bottom centre (2) | L/R 50, V 300 | Yellow spoken word, white upcoming words, black outline |
| Center Highlight | 120 | 8, shadow 2 | Centre (5) | L/R 60, V 0 | White text on semi-transparent black box |
| Minimal Clean | 96 | 5, shadow 1 | Bottom centre (2) | L/R 60, V 260 | White text, dark outline |

Why vertical margin 300 for bottom captions: it keeps subtitles above
the TikTok/Reels/Shorts interface — caption text, buttons, and progress
bar — without covering centre action.

### Visual size verification, required

- Render one test frame from an exported clip at a caption moment.
- Measure or visually confirm capital-letter height is roughly 50 to
  65 pixels on the 1080×1920 frame for Bold Bottom.
- Confirm no caption line touches the left or right edge, and no caption
  sits inside the bottom 260-pixel platform UI zone.
- Add this frame check to the test fixtures so a future style change
  cannot silently shrink captions again.

## 1.4 Save subtitle sidecars and an export manifest

Current behavior: temporary `.srt` and `.ass` files are written into the
output folder and deleted after export.

Required behavior: after a successful export, keep beside the MP4:

```text
<clip-name>.mp4
<clip-name>.srt          same captions, plain SRT timing
<clip-name>.export.json  export manifest
```

The manifest must record:

- Source file name, source start and end seconds, exported duration.
- Crop focus, layout, caption style, and every advanced edit that was
  enabled.
- Loudness normalization on/off and target.
- Encoder settings, output resolution, frame rate.
- Warnings from the final check.
- App version and export timestamp.

Acceptance criteria:

- Re-exporting the same clip overwrites its own sidecars cleanly and
  never touches another clip's files.
- Output paths still cannot escape the configured output directory.
- The publish queue can open the MP4, SRT, and manifest from the clip.

## 1.5 Export naming

Keep the existing safe file-name handling, but default new exports to:

```text
NN_short_hook_title.mp4
```

Example: `02_the_sandworm_hunts_you.mp4`. The name must identify the
clip without opening it. Never overwrite a different clip silently;
append a number if the name already exists for another clip.

---

# Phase 2 — Transcription and transcript quality

## 2.1 Give Whisper the names and jargon

Files: `server/media/localCliAdapter.ts` (`buildInlineScript`),
`src/types/clipper.ts`, Clip Studio UI, campaign glossary extraction in
`server/integrations/autoEditService.ts`.

Required behavior:

- Build an `initial_prompt` for faster-whisper from:
  - Campaign name and glossary terms already extracted from campaign
    rules.
  - A new editable **Names and jargon** field per campaign or source
    video, for example "Dune Awakening, Arrakis, Feyd-Rautha, Duke
    Leto, Bene Gesserit, sandworm, ornithopter".
  - For talking-head video only, a filler prompt so "um" and "uh" are
    transcribed instead of dropped. Do not use the filler prompt for
    trailers or gameplay voiceover.
- Pass `vad_parameters` with `min_silence_duration_ms: 500` and
  `speech_pad_ms: 200`.
- Pass `condition_on_previous_text: false` so one misheard segment does
  not poison the next.
- Keep CUDA first with clean CPU fallback, and report which device and
  model actually ran.

Acceptance criteria:

- Transcribing the Dune test video produces "Feyd-Rautha", "Duke Leto",
  "Bene Gesserit", and "sandworm" correctly, or the correction layer in
  2.2 fixes them before export.
- The terms used are saved with the source video and reused on
  re-transcription.

## 2.2 Corrections dictionary and proofreading UI

- Keep the existing brand-name correction, and add a per-campaign
  corrections dictionary: heard text → correct text. Example:
  "Sandworld" → "sandworm", "Duke Lado" → "Duke Leto".
- Apply corrections to subtitle text only. Never change word timings.
- Store each word's Whisper probability. Highlight words below 0.60
  probability in the transcript editor so the user can proofread the
  risky words first.
- Clicking a highlighted word lets the user fix it, and offers to save
  the fix to the campaign corrections dictionary.
- Show a pre-export warning if the clip transcript still contains
  uncorrected low-probability words. Warn, do not block.

## 2.3 Remove fake confidence

`groupIntoClipSuggestions` currently hardcodes confidence 0.92 and 0.90.

- Replace it with the mean word probability of the segment, or remove
  the confidence display entirely.
- Never display a measured-looking score that was not measured. The
  same rule applies to auto-find scores: label them "estimated score".

## 2.4 Model default

- Change the default Whisper model from `medium` to `small`. It is much
  faster on CPU, still accurate with a terms prompt, and the model
  download is smaller.
- Keep `medium` and `large-v3` as options, recommended only with CUDA.
- Store the model cache inside the app data directory, show download
  progress on first use, and give a clear error if the download fails
  instead of a raw Python traceback.

---

# Phase 3 — Clip selection, boundaries, and framing

## 3.1 Replace mechanical segment grouping with candidate windows

Current basic suggestions group speech until they reach about 24
seconds, up to 55 seconds, regardless of topic or hook. Replace that
with candidate generation over sentence units, reusing
`buildSentenceUnits` from `server/integrations/autoFindService.ts`.

Every candidate must be scored and explained against these tests:

1. **Standalone:** Makes sense with no context from the rest of the video.
2. **Hook:** A strong line, question, threat, or visual payoff in the
   first 3 seconds.
3. **One idea:** One topic, one promise, one payoff per clip.
4. **Natural boundaries:** Starts before a sentence or scene, ends after
   a sentence, action, or title card. Never mid-word or mid-action.
5. **Length:** Inside campaign length bounds. Default 25 to 45 seconds.
6. **Visual payoff:** Something striking happens on screen. Penalize
   menus, settings screens, and static talking over nothing.
7. **Variety:** The final set covers different topics and moods.
8. **No overlap:** Selected clips do not repeat footage. Deduplicate
   candidates with high time overlap, keeping the stronger one.

Implementation notes:

- Generate windows from sentence units, not fixed time slices.
- Deterministic keyword scoring may remain as an offline fallback, but
  it must be labelled an estimate and must not outrank the tests above.
  Loudness peaks are a supporting signal, never the main reason a clip
  is chosen, because loud does not mean good.
- Each candidate shows: title, start, end, duration, hook line, and a
  one-sentence reason. No unexplained scores.
- Reject or penalize windows that start with a pronoun or conjunction
  referring to earlier context, end mid-thought, or contain long
  speech-free stretches with no visual payoff.

## 3.2 Plan approval before creating or rendering clips

- Auto-find and auto-edit must land on a **clip plan screen** first:
  the candidate list with timestamps, titles, durations, and reasons.
- The user can untick, retitle, or nudge boundaries before anything is
  created or rendered.
- Only approved candidates become clips. Rendering is a separate,
  explicit action.
- This matches the publish queue's existing manual-approval principle
  and prevents a pile of mediocre auto-clips.

## 3.3 Boundary refinement

When a candidate is accepted:

- Snap the start to 0.3 to 0.6 seconds before the first word or scene
  change, whichever is earlier, without including the previous sentence.
- Snap the end to 0.2 to 0.5 seconds after the last word, action, or
  title card completes.
- Use silence detection and scene-change detection near the boundary to
  avoid cutting through a word, a music swell, or a camera move.
- Trim leading/trailing black frames only when they are longer than
  0.5 seconds and contain no title text. Never trim a title card that
  carries the hook or campaign text.

## 3.4 Framing preview and continuous crop focus

- Before export, show three preview frames from the clip, already
  cropped to 9:16, with subtitles and a platform safe-zone overlay
  showing where TikTok/Reels/Shorts UI will sit.
- Replace left/centre/right crop with a continuous focus slider from
  0.0 to 1.0, keeping left/centre/right as quick presets. Store the
  numeric focus on the clip.
- Warn when a face or the main subject sits inside the subtitle zone
  or outside the crop in the preview frames.
- Split-screen is suggested only when a facecam is detected or the user
  chooses it. It is never the silent default.

## 3.5 Silence trimming guardrails

Current behavior cuts silences detected at -38 dB for 0.45 seconds down
to about 0.1 seconds of padding. That is too aggressive for trailers,
gameplay, and anything with music.

Required behavior:

- Silence trimming is off by default, and off entirely for trailer,
  gameplay, sports, and music-driven video types unless the user turns
  it on after a preview.
- For talking-head video, shrink pauses longer than 0.7 seconds down to
  a natural beat of about 0.3 seconds. Never delete a pause to zero;
  keep real room sound.
- Ignore removals that would save less than 0.4 seconds. A jump cut
  costs more than a tiny saving is worth.
- Show a preview list of every removal with its duration before
  exporting, and warn if total removal exceeds 25 percent of the clip
  or the resulting pace exceeds about 190 words per minute.
- Keep the existing caption remapping, and extend the tests around it.

---

# Phase 4 — Deterministic QA and tests

## 4.1 Final check that always runs

File: `server/integrations/finalCheckService.ts`.

Split the final check into two layers:

**Layer 1, deterministic, always runs, no AI needed:**

- ffprobe: resolution is 1080×1920, duration matches the plan within
  0.5 seconds, audio and video streams exist when expected.
- Loudness: integrated loudness and true peak inside the limits in 1.2.
- Black frames: warn on black opening longer than 0.5 seconds.
- Freeze detection: warn on a frozen opening frame.
- Subtitles: caption file exists, first caption starts within the
  first 2 seconds of speech, no caption extends past the clip end.
- File size and bitrate are sane for upload.

**Layer 2, optional Ollama vision, as today:**

- Subject visibility, text covering subject, required text present,
  weak opening.
- If Ollama is offline or the model has no vision, Layer 1 results are
  still shown. Never report "check skipped" as if the clip passed.

Warnings are shown on the clip and stored in the export manifest.
Warnings never silently change clip settings.

## 4.2 Tests to add

The repo currently has no tests. Add a test runner and cover at least:

- Caption chunking: punctuation breaks, pause breaks, orphan merging,
  two-line balancing, ASS escaping of user text.
- Caption timing after silence trim and after slow-motion remapping.
- Transcript correction: brand names, corrections dictionary, timing
  preservation.
- Campaign length-bound parsing from rule text.
- Candidate deduplication: overlapping windows keep only the strongest.
- Boundary snapping: never mid-word, pads applied correctly.
- Export filter construction: loudnorm present on every audio path,
  absent safely when there is no audio.
- Golden-frame subtitle test: exported test frame has caption text of
  the expected size in the expected zone.
- Loudness test on a synthetic quiet clip and a synthetic loud clip.

## 4.3 Regression fixture: the Dune test video

Use a 6:56 horizontal trailer-style video as the acceptance fixture.
A correct clean-edit run should be able to reproduce clips equivalent
to these approved moments, with no advanced edits enabled:

| Clip | Source range | Duration |
|---|---|---|
| Find the Fremen | 0:13.0–0:45.2 | 32.2s |
| The sandworm hunts you | 2:25.0–2:56.2 | 31.2s |
| Seek shelter or perish | 3:31.3–3:58.6 | 27.3s |
| The slow blade penetrates the shield | 4:00.3–4:28.0 | 27.7s |
| Build towering bases | 4:41.2–5:14.0 | 32.8s |
| The sandworm always comes | 6:07.0–6:47.8 | 40.8s |

Pass conditions for every fixture clip: 1080×1920, burned subtitles
readable at phone size, names spelled correctly, loudness near
-14 LUFS, no internal cuts, no zoom, no hook banner, SRT sidecar and
manifest saved, deterministic final check passes.

---

## Priority order

| Priority | Fix | Why first |
|---|---|---|
| P0 | Clean Edit preset as default, advanced edits opt-in | Stops clips being ruined by default |
| P0 | Loudness normalization to -14 LUFS | Every clip sounds right on every platform |
| P0 | ASS caption engine with measured font sizes | Subtitles are the most visible quality signal |
| P0 | SRT sidecar plus export manifest | Campaigns and platforms often need them |
| P1 | Terms prompt, corrections dictionary, word probabilities | Correct names in burned captions |
| P1 | Remove fake confidence, label estimated scores | Honest UI, better user decisions |
| P1 | Default Whisper model `small`, managed model cache | Faster first run, fewer setup failures |
| P2 | Candidate windows with selection tests and plan approval | Better moments, fewer mediocre auto-clips |
| P2 | Boundary snapping and framing preview with safe zones | No mid-word cuts, no cropped-off subjects |
| P2 | Silence-trim guardrails by video type | Protects pacing on trailer/gameplay material |
| P3 | Deterministic final check plus test suite | Catches regressions before users do |

## Definition of done for the editing upgrade

- A new user can import a long video, approve a clip plan, and export
  vertical clips that need no further editing before posting.
- Default exports have large readable subtitles, correct names, leveled
  audio, clean framing, and no pacing damage.
- Every advanced edit is visible, optional, previewed, and recorded in
  the export manifest.
- The Dune regression fixture passes, and the test suite runs in CI
  before any release build is published.
