Fix the remaining problems in Whop Clipper after commit cdf1067. Phases 1-4 of the editing upgrade are mostly implemented. Do NOT redo them and do NOT add new features. This is a bug-fix and cleanup pass only.

Rules:
- Do not break existing campaigns, clips, publish queue, earnings, MCP tools, or saved settings.
- Every database migration must be idempotent and must never lose existing user data.
- Keep Clean Edit as the default: single layout, centre crop, captions on, Bold Bottom, silence trim off, zoom none, key-moment off, no hook banner, loudness normalization on at -14 LUFS. Advanced edits stay opt-in.
- Do not add cloud services. Video, audio, and transcripts stay local.
- Add or update tests for every fix below, then run: npm run lint and npm test. Report the exact results. If a test cannot run in your environment, say so instead of claiming it passed.

Fix these in priority order:

P0 - DATA LOSS AND WRONG-STATE BUGS
1. Crop migration backfill: server/db.ts added crop_focus_x REAL NOT NULL DEFAULT 0.5 with no backfill from the old crop_focus label, so existing left/right clips read back as centre and saving makes centre permanent. Add an idempotent migration that backfills crop_focus_x from crop_focus (left=0, center=0.5, right=1) for rows that were never explicitly set with the slider. If you cannot distinguish unset rows, backfill only where crop_focus is left/right and crop_focus_x is exactly 0.5, and document that choice. Add a migration test with a pre-existing left and right clip.
2. Label-only crop updates are ignored: updateClip resolves cropFocus against the existing cropFocusX, so auto-edit's AI crop choice and any PUT with only cropFocus have no effect. When cropFocus is provided without cropFocusX, map it to 0/0.5/1. When both are provided, cropFocusX wins. Add tests for both cases.
3. Stale Clip Studio draft after auto-edit: handleAutoEditActiveClip does not refresh draft crop X, advanced edits, caption, and overlay state, so the next export can overwrite the auto-edit with stale values. After auto-edit returns, reload the clip and reset every draft field from the saved clip before allowing export.
4. Partial campaign updates wipe terms/corrections: validateCampaignInput defaults termsJargon to '' and correctionsDictionary to [] and always writes them. Distinguish "field absent" from "field intentionally cleared": absent means keep existing values, explicit empty string/array means clear. Apply the same rule to any other campaign fields with this bug. Add an API test.
5. Terms duplication: the per-video Transcription Hints field falls back to campaign terms, saving copies them into the video, and transcription concatenates campaign + video terms, duplicating everything. The per-video field must show only video-specific terms, use campaign terms as placeholder/help text only, and transcription must deduplicate terms case-insensitively before building the Whisper prompt. Also make sure the fallback campaign is the video's own campaign, not whichever campaign is selected in the UI.

P1 - BYPASSES THAT SKIP THE NEW PIPELINE
6. Legacy auto-clips route: POST /api/campaigns/:id/auto-clips still uses mechanical groupIntoClipSuggestions with no candidate scoring, no boundary snapping, no plan approval, and no terms/corrections/model cache. Route it through the same candidate + plan flow as Clip Studio, or remove the route and its UI entry points if nothing uses it. Do not leave a second, worse clipping path.
7. Auto-find transcription bypass: autoFindService transcribes without the Whisper model cache directory and saves the transcript without applying the corrections dictionary. Pass cacheDir, terms, and corrections exactly like the main transcribe route.
8. Auto-edit of an existing clip must snap boundaries with boundaryService and fully reset advanced edits to Clean Edit unless the user explicitly chose otherwise. It currently preserves hook banner, caption settings, loudness, key-moment zoom/slow-mo, and overlay silently.
9. Caption preview mismatch: Clip Studio preview uses fixed 5-word chunks by progress while export uses ASS chunkWords (max 6 words / 36 chars / pause and punctuation breaks). Extract chunkWords into a shared module used by both server export and client preview so preview timing and text match the exported captions exactly.

P1 - QA THAT MUST NOT FAIL OPEN
10. Deterministic final check: loudness measurement failure currently becomes info and can still pass; blackdetect/freezedetect errors are silently skipped; the detail text claims H.264+AAC without checking codecs; duration and subtitle expectations ignore silence trimming. Fix all four: a failed check is a warning, never a pass; verify codecs with ffprobe before claiming them; compute expected duration and subtitle timing after silence-trim remapping.
11. CI must run tests: add npm test to .github/workflows/build-windows.yml after lint and before dist:win, so a failing test blocks the release build. Tests that need ffmpeg must either install/use it in CI or skip with a clear message, never silently pass.

P2 - CLEANUP
12. Mock mode sidecars: mockAdapter returns .srt/.export.json paths that do not exist on disk, with hardcoded fps 60 and appVersion 1.0.0. Either write real placeholder sidecar files in mock mode or return null paths and make Publish Queue handle that state honestly.
13. Orphan sidecars: a failed export can leave an .srt with no MP4, and export naming collision checks only look for .mp4 files, so orphan .srt/.export.json can be silently overwritten. Write the .srt to a temp name and rename it only after ffmpeg succeeds, and include .srt and .export.json in collision checks.
14. Caption orphan merge: merged captions can reach 7 words and ignore the 36-character limit. Enforce both limits during merging; if merging would break them, keep the orphan as its own caption.
15. Manifest accuracy: record output fps (not source fps), record whether the bundled Poppins font or the Arial fallback was used, and include all export warnings (no audio, trim requested but not applied, font fallback), not only final-check warnings.
16. Move the specification/report markdown files out of public/assets/aistudio/ into docs/ so they stop shipping inside the app build. Keep the aistudio screenshots only if the UI actually uses them.
17. Update README.md: document Clean Edit defaults, -14 LUFS loudness, ASS captions with bundled font, .srt/manifest sidecars, terms/jargon and corrections dictionary, candidate plan approval, crop slider and safe-zone preview, deterministic final check, and npm test. Correct the "all data stays strictly local" claim to mention optional Whop API sync, yt-dlp downloads, GitHub update checks, and MCP assistants.

Boundary snapping edge cases to fix and test while you are in boundaryService.ts:
- Neighbouring words within 0.15s must not be pulled into the clip.
- Snapped start must never cut into the first word.
- Rounding to 0.1s must not break the previous/next sentence guards; round outward, not inward.
- The max-duration cap must end at a word boundary, never mid-word.
- Re-run overlap dedupe after snapping, since snapping can make candidates overlap again.
- Do not return candidate windows below the campaign minimum length; the current 6-second floor lets through clips that violate campaign rules.

Acceptance criteria:
- An existing database with left and right cropped clips opens with framing intact after migration, and re-saving does not change it.
- Auto-edit crop choice visibly changes the exported framing.
- Updating a campaign name via API does not erase its terms or corrections.
- Transcribing with campaign terms plus video terms sends each term to Whisper once.
- There is exactly one clipping pipeline: every path uses candidate scoring, boundary snapping, plan approval, terms, corrections, and model cache.
- Caption preview text and timing match the exported ASS captions for the same clip.
- A clip with unmeasurable loudness shows a warning, not a pass.
- CI fails if npm test fails.
- npm run lint and npm test both pass, and you report their real output.

When finished, report: files changed, migration behavior, test results, and anything from this list you could not fix and why. Do not claim a fix works unless a test or a real export proves it.
