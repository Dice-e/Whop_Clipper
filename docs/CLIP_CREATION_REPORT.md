# Whop Clipping — Clip Creation Report

## How to use this document

This report explains exactly how six vertical clips were created from one
long horizontal video for Whop clipping, what elements were needed, and the
rules that were followed. It is written so it can be fed to Google AI Studio
(Gemini) or another AI assistant as context.

If you are an AI assistant reading this document:

- Follow the workflow, output specifications, subtitle rules, and
  "do not" list in this report when asked to plan or create similar clips.
- Produce a clip plan first (timestamps, titles, reasons) and wait for
  approval before rendering, unless the user explicitly says to render
  immediately.
- Do not claim you rendered a video if you only produced a plan, a script,
  or commands. State clearly which of those you produced.
- Campaign rules from the user (required length, caption, hashtag, tag,
  watermark, account mention, format) always override the defaults here.
- Keep edits basic and clean. Never add effects, zooms, music, or internal
  cuts that could ruin a clip unless the user explicitly asks for them.

---

## 1. Summary

- **Goal:** Turn one long video into multiple short vertical clips for
  Whop clipping, with subtitles and basic edits only.
- **Source video:** A Dune: Awakening trailer / gameplay video,
  6 minutes 56 seconds, horizontal.
- **Output:** 6 vertical clips, 27 to 41 seconds each, 1080×1920,
  with burned-in subtitles and leveled audio.
- **Editing philosophy:** Trim, reframe, subtitle, level the audio.
  Nothing else. The original pacing, dramatic pauses, music, and scene
  order inside each clip were left completely untouched.

## 2. Elements needed

### Required inputs

| Element | What is needed | Notes |
|---|---|---|
| Source video file | The full-length video to clip from | Must be footage the user owns or has permission to clip, for example campaign-provided source material |
| Campaign rules (if any) | Required clip length, caption text, hashtags, tags, watermark, account mention, platform | Ask for these first. If none are provided, use the defaults in this report |
| Destination format | Vertical 9:16 by default | For TikTok, Reels, and Shorts style Whop clipping |
| Approval | User approval of the clip plan | Show timestamps and titles before rendering |

### Required tools

| Tool | Version used | Purpose |
|---|---|---|
| Python | 3.12.3 | Runs the transcription and clip-rendering scripts |
| ffmpeg / ffprobe | 8.1.2 | Inspecting, cropping, scaling, subtitle burn-in, audio leveling, encoding |
| faster-whisper | 1.2.1, `small` model | Local speech-to-text with word-level timestamps. Free, private, no API key |
| Pillow | 13.0.0 | Image handling in the wider video-editing workflow |
| Poppins ExtraBold font | Bundled TTF | Subtitle font. Bold, highly readable on mobile |
| A video-editing skill / workflow | social-media-skills/video-editing-skill, adapted | Provided the transcription script, fonts, and the plan-before-render workflow |

### Optional elements

- An existing `.srt` / `.vtt` transcript, if the source already has one.
  This is faster, but word timing is estimated and filler words are
  usually missing.
- A Groq or OpenAI API key for faster cloud transcription. This was
  **not** used here, because local transcription keeps the audio private
  and costs nothing. Only use a cloud route if the user chooses it
  knowing the audio leaves their machine.
- Posting captions, titles, and hashtags for each clip (see section 10).

### Not needed

- No OpenCV. No script in this workflow uses it.
- No paid API, no posting account, and no social-media connector.
  Posting is a separate, optional step that needs its own approval.

## 3. Source video facts

Measured with ffprobe before any editing:

| Property | Value |
|---|---|
| Duration | 416.35 seconds (6:56) |
| Resolution | 1920×1080 (16:9) |
| Frame rate | 29.97 fps |
| Video codec | H.264 |
| Audio | AAC, 48 kHz, stereo |
| File size | 85.6 MB |
| Overall bitrate | About 1.65 Mbps |

Always inspect the source first. Resolution, frame rate, duration, and
whether the action sits in the centre of the frame decide how the
vertical crop must be handled.

## 4. Workflow, step by step

### Step 1 — Ask for what is missing

Ask in one message only for what the request does not already answer:

1. Which video file, and is it theirs or campaign-provided?
2. Campaign rules, if any (length, caption, hashtag, tag, watermark).
3. Where the clips are going (vertical social by default).
4. Anything that must stay exactly as it is.

### Step 2 — Check the setup

Run a setup check that confirms Python, ffmpeg, ffprobe, Pillow, and a
transcription route are available before starting. Fix anything missing
first, so a render never fails halfway.

### Step 3 — Transcribe locally with word timestamps

Command pattern used:

```bash
HF_HOME=<model-cache-folder> <python> scripts/transcribe.py SOURCE.mp4 \
  --out work/ \
  --engine local \
  --model small \
  --terms "Dune Awakening, Arrakis, Joel Bylos, Funcom, Bene Gesserit, \
Harkonnen, Atreides, sandworm, ornithopter, spice, Landsraad, Fremen, \
Reverend Mother, Beast Rabban"
```

Key points:

- `--engine local` is passed explicitly. The transcription script would
  otherwise prefer a Groq or OpenAI key from the environment and send
  the audio to that provider.
- `--terms` lists names and jargon from the video so they are spelled
  correctly in the transcript and subtitles.
- The transcriber is prompted to write down filler words, because
  speech-to-text models normally drop them.
- Voice-activity detection skips long silences, where Whisper otherwise
  invents words.
- Output: `transcript.json` (every word with start and end time in
  seconds) and `transcript.txt` (one timestamped line per sentence).
- Result for this video: **733 words, 70 lines**, English, in about
  90 seconds of processing.

### Step 4 — Read the whole transcript and pick clip moments

Read the entire transcript before choosing anything. A good Whop clip
moment must pass all of these tests:

1. **Standalone:** It makes sense with no context from the rest of the
   video. It has a clear beginning and a satisfying end.
2. **Hook in the first seconds:** A strong line, question, threat, or
   visual payoff arrives immediately, not after 15 seconds of setup.
3. **One idea per clip:** One topic, one promise, one payoff. Do not
   cram two unrelated topics into one clip.
4. **Natural boundaries:** Start just before a sentence or scene begins.
   End just after a sentence, action, or title card completes. Never cut
   mid-word or mid-action.
5. **Right length:** About 25 to 45 seconds for this kind of trailer
   material. Long enough to deliver value, short enough to rewatch.
6. **Visual payoff:** Prefer moments where something visually striking
   happens on screen, not menus or static talking over a settings screen.
7. **Variety across the set:** Different topics and moods across the
   clips (story, danger, survival, combat, building, endgame), so the
   set does not feel like six copies of the same clip.
8. **No overlap:** Clips should not repeat the same footage. Adjacent
   clips are fine if each one stands alone.

Moments that were rejected here: the ESRB rating card at the start,
PlayStation settings and graphics-mode menus (informative but visually
boring), and long travel or map sections with no payoff.

### Step 5 — Check the vertical framing before rendering

Extract one frame from the middle of each proposed clip, centre-cropped
to 9:16, and view them as a contact sheet. This confirms:

- The main subject or action stays in frame after cropping.
- No important text, face, or HUD element is cut in half.
- The subtitle zone at the bottom will not cover the key action.

For this video the action was centred, so a plain centre crop worked
for every clip. If the subject is off-centre in another video, shift
the crop window toward the subject for that clip instead of using a
blind centre crop.

### Step 6 — Present the clip plan and get approval

Show the user, for each clip: title, start and end timestamps in the
source, duration, and one line on why it works. Also state the edit
style (vertical crop, burned subtitles, leveled audio, no internal
cuts, no effects). Wait for a yes before rendering.

### Step 7 — Build subtitles from word timestamps

Subtitles are generated from the word-level transcript, per clip, with
times shifted so each clip starts at 0. Full rules are in section 6.

### Step 8 — Render each clip with ffmpeg

One ffmpeg command per clip. Full specification is in section 7.
Render and check one clip first, fix any style problem, then render
the rest as a batch.

### Step 9 — Verify every clip

Check each finished clip before delivering it. Full checklist is in
section 8.

### Step 10 — Deliver clips plus posting material

Deliver the MP4 files, matching `.srt` subtitle sidecars, a contact
sheet preview, and copy/paste titles, captions, and hashtags with a
suggested posting order.

## 5. The six clips that were created

Timestamps are positions in the original 6:56 source video.

| # | Clip title | Source start | Source end | Duration | Why it works |
|---|---|---|---|---|---|
| 1 | Find the Fremen | 0:13.0 | 0:45.2 | 32.2s | Opens on a direct mission hook, then story, conspiracies, and choosing Atreides or Harkonnen |
| 2 | The sandworm hunts you | 2:25.0 | 2:56.2 | 31.2s | Sandbike, vibration warning, fleeing, and the sandworm chase payoff |
| 3 | Seek shelter or perish | 3:31.3 | 3:58.6 | 27.3s | Sandstorms, night patrols, weapons and abilities. Pure survival pressure |
| 4 | The slow blade penetrates the shield | 4:00.3 | 4:28.0 | 27.7s | Combat schools and abilities, ending on an iconic line |
| 5 | Build towering bases | 4:41.2 | 5:14.0 | 32.8s | Base building, huge strongholds, machines, and decorating |
| 6 | The sandworm always comes | 6:07.0 | 6:47.8 | 40.8s | Deep Desert PvE/PvP, spice blows, sandworm ending, and title card |

Boundary rules that were applied:

- Start 0.3 to 0.6 seconds before the first word, so the opening does
  not feel clipped.
- End 0.2 to 0.5 seconds after the last word or action completes.
- Clip 2 ends after the chase payoff, before the fade to black.
- Clip 6 ends on the title card, before the release-date card.
- No clip starts or ends mid-sentence.

Suggested posting order, strongest hook first: **02, 06, 01, 04, 03, 05**.
Space the posts out rather than posting all six at once, unless the
campaign says otherwise.

## 6. Subtitle system

### Format

- Subtitles are **burned into the video** using an ASS subtitle file,
  because most viewers watch muted and Whop clips must work with no
  sound.
- A matching `.srt` sidecar file is also saved for each clip, in case a
  campaign or platform wants separate captions.
- Do not burn captions into a video that will also receive an uploaded
  SRT on the same platform, or viewers with captions on see both.

### Caption chunking rules

Words from the transcript are grouped into short, readable captions:

- Break at sentence punctuation (`.`, `?`, `!`).
- Break at a pause longer than 0.85 seconds between words.
- Break at a comma once the caption has at least 3 words.
- Break at a maximum of 6 words or 36 characters per caption.
- Merge a trailing chunk of 1 to 2 words into the previous caption if
  the combined caption stays at 7 words or fewer, so no caption is a
  lonely orphan word like "are.".
- Balance each caption into at most two lines, splitting near the
  middle so both lines are similar in length.
- Caption timing: start at the first word's start time. End at the next
  caption's start, unless there is a long pause, in which case end
  0.45 seconds after the last word so subtitles disappear during
  dramatic pauses and action-only moments.
- Caption counts in the finished clips: 16, 9, 8, 13, 14, and 12.

### Subtitle style (exact ASS values used)

```text
PlayResX: 1080
PlayResY: 1920
Font: Poppins ExtraBold
Font size: 132
Primary colour: white (&H00FFFFFF)
Outline colour: black (&H00000000), outline width 8
Shadow: 2, back colour &H64000000
Alignment: 2 (bottom centre)
Margins: left 50, right 50, vertical 300
```

Why these values:

- The vertical margin of 300 pixels keeps subtitles above the
  TikTok/Reels/Shorts interface (caption text, buttons, progress bar)
  without covering the centre action.
- White bold text with a thick black outline stays readable over bright
  sand, dark scenes, and busy gameplay.
- The font size was tested visually. At size 62 and then 84 the
  subtitles rendered far too small, because libass scales ASS font
  sizes relative to the script resolution and the Poppins cap height is
  much smaller than its nominal size. Size 132 produced a measured
  capital-letter height of about 57 pixels on a 1080×1920 frame, which
  is large and readable on a phone without dominating the picture.
  Always render one test frame and measure or view the subtitle size
  instead of trusting the nominal number.

### Transcript corrections

Speech-to-text mishears names. Every subtitle was proofread and these
corrections were applied to subtitle text only:

| Transcript heard | Correct subtitle |
|---|---|
| Fade Rautha | Feyd-Rautha |
| Duke Lado | Duke Leto |
| the Slowblade | the slow blade |
| Hunter Seeker | Hunter-Seeker |
| death stills | deathstills |
| Though in June | Though in Dune |
| the Sandworld | the sandworm |
| sand worm | sandworm |
| sand bike | sandbike |
| weapons and unlocked abilities | weapons and unlock abilities |
| Flee, | Flee. |

Rule: fix misheard names and terms before rendering, because burned-in
captions cannot be corrected afterwards. When unsure of a name, check
the official spelling instead of guessing.

## 7. Render specification

### Video

| Setting | Value |
|---|---|
| Output resolution | 1080×1920 (9:16 vertical) |
| Crop | Centre crop to 9:16 from the 16:9 source: `crop=ih*9/16:ih` |
| Scaling | Lanczos to 1080×1920 |
| Frame rate | 30 fps |
| Codec | H.264, High profile, level 4.1, `yuv420p` |
| Quality | CRF 20, preset `veryfast` |
| Container | MP4 with `+faststart` so it plays immediately when uploaded |

Notes:

- Cropping 1920×1080 to 9:16 keeps a roughly 608×1080 centre slice,
  which is then upscaled to 1080×1920. This is softer than native
  vertical footage, which is expected and acceptable for clipping.
  Do not add sharpening or AI upscaling unless asked.
- CRF 20 with the `veryfast` preset was chosen after a first test at
  CRF 18 / `medium` took about 107 seconds for one 32-second clip.
  The final settings rendered each clip in roughly 45 seconds with no
  visible quality loss for social upload, where platforms recompress
  anyway.
- Finished file sizes ranged from 11.2 MB to 29.8 MB. The combat clip
  was largest because fast motion needs more bitrate.

### Audio

| Setting | Value |
|---|---|
| Processing | Single-pass loudness normalization: `loudnorm=I=-14:TP=-1.5:LRA=11` |
| Target loudness | -14 LUFS, true peak ceiling -1.5 dB |
| Codec | AAC, 160 kbps, 48 kHz, stereo |
| Original music and sound | Kept exactly as in the source |

Measured loudness of the finished clips ranged from about -13.1 to
-14.5 LUFS, with true peaks between about -1.3 and -2.7 dB. That is
the right zone for TikTok, Reels, and Shorts.

### Exact ffmpeg command pattern

```bash
ffmpeg -y \
  -ss <START_SECONDS> -i SOURCE.mp4 -t <DURATION_SECONDS> \
  -vf "crop=ih*9/16:ih,scale=1080:1920:flags=lanczos,\
subtitles='<CLIP>.ass':fontsdir='<FONT_FOLDER>',fps=30,format=yuv420p" \
  -af "loudnorm=I=-14:TP=-1.5:LRA=11" \
  -c:v libx264 -preset veryfast -crf 20 \
  -profile:v high -level 4.1 \
  -c:a aac -b:a 160k -ar 48000 -ac 2 \
  -movflags +faststart \
  <CLIP>.mp4
```

### What was deliberately NOT done

- No internal cuts. The trailer's dramatic pauses were kept, because
  removing silences and filler words is a talking-head technique that
  would ruin a cinematic trailer's pacing.
- No punch-in zooms on cuts, because there are no internal cuts to hide.
- No transitions, effects, filters, speed ramps, or colour changes.
- No added music, sound effects, or voiceover.
- No hook text overlay, watermark, logo, or end card, because no
  campaign rule required one.
- No blurred-background padding and no black bars. Full-frame vertical
  crop only.
- No reordering of scenes inside a clip. Each clip is one continuous
  slice of the original video.

## 8. Quality checks performed

Every clip passed these checks before delivery:

1. **Technical probe:** ffprobe confirmed 1080×1920, 30 fps, H.264
   video, AAC 48 kHz stereo audio, and the expected duration for
   all six clips.
2. **Visual contact sheet:** One frame was extracted from each finished
   clip at a subtitle moment and the six frames were viewed side by
   side. Subtitles were large, readable, correctly positioned, and not
   covering the main action. Framing kept the subject in shot.
3. **Subtitle proofread:** Every `.srt` was read in full. Names and
   terms were corrected, and one clip was re-rendered after fixing
   "sand worm" to "sandworm", "sand bike" to "sandbike", and
   "Flee," to "Flee.".
4. **Loudness measurement:** Each clip was measured with ffmpeg
   loudnorm analysis. All landed near -14 LUFS with safe true peaks.
5. **Boundary check:** No clip starts or ends mid-word, mid-sentence,
   or mid-action. Endings land on a completed line, an action payoff,
   or a title card.
6. **First-clip test:** The first clip was rendered and inspected
   before the batch. This caught subtitles that were too small, which
   were fixed before rendering the rest.

## 9. Output file inventory

```text
dune_awakening_whop_clips/
  01_find_the_fremen.mp4            32.2s   14.5 MB
  01_find_the_fremen.srt
  02_sandworm_hunts_you.mp4         31.2s   16.8 MB
  02_sandworm_hunts_you.srt
  03_seek_shelter_or_perish.mp4     27.3s   11.2 MB
  03_seek_shelter_or_perish.srt
  04_slow_blade.mp4                 27.7s   29.8 MB
  04_slow_blade.srt
  05_build_towering_bases.mp4       32.8s   16.1 MB
  05_build_towering_bases.srt
  06_sandworm_always_comes.mp4      40.8s   16.2 MB
  06_sandworm_always_comes.srt
  contact_sheet.jpg                 preview frames from all 6 clips
  posting_captions.txt              titles, captions, hashtags, posting order
  CLIP_CREATION_REPORT.md           this report
```

File naming rule: two-digit number, then a short snake_case title taken
from the clip's hook line. Names must make the clip identifiable without
opening it.

## 10. Posting pack elements

For each clip, prepare:

- **Title / hook:** Short, curiosity-driven, based on the clip's best
  line. Example style: "The sandworm hunts ANY vibration".
- **Caption:** One or two sentences that add context or ask a question
  the comments can answer. Do not repeat the whole transcript.
- **Hashtags:** The game or topic name, the franchise, the specific
  subject of the clip, and two or three broad category tags. About
  seven hashtags per clip is enough.
- **Campaign elements:** Add the campaign's required tag, hashtag, or
  account mention to every caption before posting, if one exists.
- **Posting order:** Strongest hook first, then alternate moods so
  consecutive posts do not feel identical.
- **Spacing:** Space posts out instead of posting the whole set at
  once, unless the campaign instructs otherwise.

## 11. Adapting this workflow to a different video

### Talking-head or podcast video

- The silence, filler-word, stutter, and retake removal from the
  video-editing skill becomes useful here, because raw talking-head
  recordings contain dead air. Show the cut plan and get approval
  before rendering, and never cut words that carry meaning.
- Keep habit words such as "like", "so", and "you know" unless the
  user names them as safe to remove.
- Punch-in zooms can hide jump cuts in a single continuous shot.
  Never punch in on a screen recording.

### Gameplay with a facecam

- A plain centre crop may cut off the facecam or the gameplay HUD.
  Check frames first. Options, in order of preference: crop toward the
  action, use a stacked layout with facecam on top and gameplay below,
  or keep the full frame over a blurred background if the campaign
  allows it.
- Keep subtitles clear of the facecam and of important HUD elements.

### Already-vertical source

- Skip the crop. Scale or pad to 1080×1920 only if needed, and check
  that existing burned-in captions in the source do not clash with the
  new subtitles. If the source already has good captions, do not add
  a second set.

### Music under the voice

- Silence detection will treat music as sound. Disable voiced-gap
  detection and rely on the transcript for cut points.
- Do not add more music on top unless the user asks.

### Very long source (over one hour)

- Transcription and rendering take roughly half to one times the video
  length locally. Plan first, render once, and consider a faster
  transcription model for a first pass.

## 12. Troubleshooting lessons

| Problem | Cause | Fix |
|---|---|---|
| Subtitles render far too small | libass scales ASS font size relative to script resolution, and the font's cap height is smaller than its nominal size | Render one test frame, measure the text, and increase the ASS font size until capital letters are about 55 to 60 pixels tall on a 1080×1920 frame |
| Names spelled wrong in subtitles | Speech-to-text mishears proper nouns | Pass a `--terms` list before transcribing, proofread every caption, and apply a corrections list before rendering |
| Subject cut off in vertical crop | Action is not centred in the source | Extract test frames first and shift the crop window per clip, or use a stacked layout for facecam footage |
| Render is very slow | High-quality encoder preset on limited CPU | Use `veryfast` preset and CRF 20. Platforms recompress uploads anyway |
| Clip feels rushed or choppy | Pauses were removed from material that needed them | Do not apply talking-head silence removal to trailers, cinematics, or dramatic material |
| Audio too quiet or clipping on social | Source loudness does not match platform targets | Normalize to about -14 LUFS with a -1.5 dB true-peak ceiling, then measure the result |
| Subtitles hidden behind platform UI | Bottom margin too small | Keep a vertical margin around 300 pixels on a 1920-tall frame |

## 13. Reusable prompt for Google AI Studio

Copy, paste, and fill in the placeholders:

```text
You are my Whop clipping editor. Use the attached clip creation report
as your workflow and quality standard.

Source video: [attach or link the video, or paste its transcript with
timestamps]
Topic / game / creator: [name]
Campaign rules: [required length, caption, hashtags, tag, watermark,
or "none provided"]
Number of clips wanted: [for example, 6]
Clip length: [for example, 25 to 45 seconds]
Format: vertical 1080x1920, burned-in subtitles, basic clean edits only

First, give me a clip plan only. For each clip include: title, start
and end timestamps in the source, duration, the hook line, and one
sentence on why it will work as a standalone clip. Apply the clip
selection tests from the report: standalone, hook in the first
seconds, one idea, natural boundaries, right length, visual payoff,
variety across the set, and no overlap.

Do not add unnecessary edits. No internal cuts, zooms, effects,
transitions, added music, or hook overlays unless I ask for them or
the campaign rules require them.

After I approve the plan, give me: (1) the exact subtitle text per
clip with names spelled correctly, (2) the ffmpeg commands or a
Python script that renders each clip using the report's render
specification, and (3) a title, caption, and hashtags per clip with a
suggested posting order. Do not claim the videos are rendered unless
you actually rendered them.
```

## 14. One-page checklist

```text
[ ] Source video received, permission or campaign source confirmed
[ ] Campaign rules collected, or defaults agreed
[ ] Source inspected with ffprobe (duration, resolution, fps, audio)
[ ] Setup checked (Python, ffmpeg, transcription route, font)
[ ] Transcribed locally with word timestamps and a terms list
[ ] Whole transcript read before choosing clips
[ ] Clip moments pass: standalone, hook, one idea, natural boundaries,
    right length, visual payoff, variety, no overlap
[ ] Vertical framing checked with test frames / contact sheet
[ ] Clip plan shown to the user and approved
[ ] Subtitles chunked, proofread, names corrected
[ ] First clip rendered and inspected before the batch
[ ] All clips rendered: 1080x1920, burned subtitles, -14 LUFS,
    H.264 + AAC, faststart
[ ] Every clip verified: probe, visual check, subtitle read, loudness
[ ] Clips, SRT sidecars, contact sheet, and posting pack delivered
[ ] No unnecessary edits were added at any point
```
