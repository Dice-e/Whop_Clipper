Fix all remaining known problems in Whop Clipper after commit 5a032ee. The editing upgrade and previous cleanups are done, CI is green (lint + npm test + Windows build). Do NOT redo finished work and do NOT add new features. This is the last bug-fix pass: fix every item below, add tests, and keep CI green.

Rules:
- Do not break existing campaigns, clips, publish queue, earnings, MCP tools, backups, or saved settings.
- Migrations and restore must never lose or silently change existing user data.
- Keep Clean Edit defaults and opt-in advanced edits exactly as they are.
- Never invent media facts: unknown duration, resolution, or fps stays unknown (null), never a made-up number.
- Run npm run lint and npm test, report the real output. Do not claim a fix works without a test proving it.

MUST FIX - DATA LOSS / WRONG RESULTS

1. Old-backup crop restore loses framing. Restoring a backup with left/right crop label at crop_focus_x = 0.5 becomes centre, because restore derives the label from x. On restore, if the backup predates the crop slider (or x is exactly 0.5 with a left/right label), map the label to x: left=0, center=0.5, right=1. New backups with an explicit slider value must restore that exact value. Test both old and new backup shapes.
2. One last crop flip on upgrade. Databases upgrading from the previous every-startup backfill get one more backfill on first run of the new code, flipping a deliberately centred clip with a left/right label. Guard it: only backfill rows that have never been written by slider-aware code, using the migration flag plus a per-row marker or version if needed. Document the exact rule. Test the upgrade path from each historical schema shape, including the truly pre-crop_focus_x-column shape.
3. Export atomicity as a set. MP4, SRT, and manifest currently rename individually; if MP4 succeeds and SRT/manifest fails, a finished-looking clip remains, possibly paired with a stale SRT from a previous export. Stage all three as temp files, then commit together; on any failure, remove the partial set and leave the previous export untouched. Test by forcing the SRT or manifest rename to fail and asserting no partial or stale-mismatched set remains.
4. False "no candidates" results. Auto-find slices the pool to top 24 before the strict post-snap length filter, so valid lower-ranked moments are discarded when the top 24 snap invalid. Apply strict campaign length filtering before slicing, or keep scanning until enough valid candidates are found. The zero-candidate note must only appear when truly nothing qualifies. Test with more than 24 invalid top candidates followed by valid ones.
5. Mock transcription invents a timeline. With unknown duration, mock mode fabricates a 180s transcript with invented segments that flow into the database and auto-find candidates. Mock transcripts must be clearly labelled as mock everywhere they appear (DB flag, API, UI), and auto-find must refuse to generate real candidates from mock transcripts, or label the whole plan as preview-only and block approval/export from it.

SHOULD FIX - CORRECTNESS GAPS

6. Final check silently skips duration. If expected duration is undefined, the duration check is omitted and the clip can pass. Missing expectation is a warning, never a silent pass.
7. Legacy manifests false-warn. Manifests without plannedDurationSeconds fall back to source end-start, so old silence-trimmed or slow-mo clips warn incorrectly. For legacy manifests, either skip the duration comparison with an explicit "legacy manifest, duration not verified" warning, or reconstruct planned duration from stored trim/slow-mo settings. Never compare against a wrong expectation.
8. Probe failure hides in the manifest. If output probing fails, exportedDurationSeconds falls back to planned duration with no warning. Record null plus a warning instead; never copy planned into probed.
9. Dead loudness warning. "Loudness could not be applied" can never fire because loudnessApplied is set true before ffmpeg runs. Set it only after successful export, and verify with the final-check loudness measurement. Enabled-but-failed loudness must produce a warning and manifest applied=false.
10. Invented fps values. DB restore defaults fps to 30, source_videos defaults fps to 30, and local probe defaults to 30 when frame rate is missing, so real manifests can contain made-up fps. Unknown fps stays null end to end: probe, DB, API, UI ("unknown"), manifest. Migrate existing default-30 rows only if you can prove they were defaults; otherwise leave data and fix the code paths.
11. Zero sentinel values. Unknown duration/width/height/fps stored as 0 can be treated as real by consumers that do not guard. Use NULL in the database and null in the API, with a migration converting existing 0 sentinels to NULL where 0 cannot be a real value.
12. Candidate edit cap with unknown duration. Editing allows up to 600s when source duration is unknown. Cap edits by campaign max length and, when duration is known, by source duration. Unknown duration must not grant a larger cap.
13. Temp file leaks. Temp text files written before the try block leak if a later pre-ffmpeg write throws. Create all temp files inside the protected block with cleanup in finally, covering every failure path. Test by forcing a pre-ffmpeg write failure and asserting no temp files remain.
14. Manifest update fails silently. Final-check warnings failing to persist into the manifest is swallowed. Surface the failure in the API response and UI, and log it. A clip must not report "final check saved" when it was not.
15. Manifest temp name collision. Server manifest-update temp uses pid + timestamp only. Use pid + randomUUID like the adapter.
16. Windows rename over open file. Atomic rename fails if the destination MP4 is open in a preview player. Catch this specific failure and return a clear, actionable error ("Close the preview/player using this file and export again") instead of a raw filesystem error. Do not fall back to non-atomic overwrite silently.

POLISH

17. Crop-edge warning noise. The crop-edge warning fires on every legitimate left/right export. Only warn when framing is actually at risk, for example when the subject/safe-zone check fails or crop is at an extreme with required overlay present. A normal left/right export produces no warning. Test both cases.
18. Fonts env var downgrade. A stale WHOP_CLIPPER_FONTS_DIR suppresses bundled Poppins and falls back to Arial. Resolution order: explicit env dir if it actually contains Poppins-ExtraBold.ttf, otherwise bundled fonts, otherwise Arial with warning. Test with an empty env dir.
19. Hook font fallback unrecorded. Record font fallback in the manifest whenever any burned text (captions, hook banner, required overlay) used Arial instead of Poppins, including when captions are disabled but a hook is present.
20. Prompt file shipped in the app. Move the prompt/spec markdown out of public/assets/aistudio/ into docs/ so it is not publicly served with the bundle. Nothing under public/ should be internal documentation.
21. README atomicity claim. After fix 3, make the README claim match reality exactly: describe the export set commit/rollback behavior truthfully.
22. Subtitle timing check both directions. Flag first caption starting more than 2s late AND more than 1s before first speech (early), accounting for silence-trim remapping.
23. Zero-result AI mislabel. When auto-find returns zero candidates after AI scoring ran, usedAi must stay true and the note must say AI scoring ran but nothing met the bounds.
24. Missing snapping test. Add a direct unit test: a candidate that boundary snapping shrinks below the campaign minimum is rejected, and one that snapping stretches to exactly the minimum at a word boundary is kept.
25. Migration test shape. Extend crop migration tests to the truly pre-crop_focus_x-column database shape, plus restore tests from item 1.

Acceptance criteria:
- Restoring old and new backups preserves crop framing exactly; upgrading from every historical schema shape never flips deliberate framing.
- A failed export never leaves a partial or stale-mismatched MP4/SRT/manifest set.
- Auto-find returns valid candidates whenever they exist, and the zero note is always truthful.
- Mock data can never become a real plan, export, or manifest.
- Unknown media facts stay null from probe to manifest; no invented fps/duration anywhere.
- Final check never silently skips, never compares against a wrong or copied expectation, and loudness applied status is verified, not assumed.
- No temp leaks, no silent manifest failures, clear error when the output file is open elsewhere.
- No warning noise on normal exports; font fallback always recorded; no internal docs in public/.
- npm run lint and npm test pass locally and in CI.

When finished, report: files changed, migration/restore rules you implemented, test results with real output, and anything you could not fix and why.
