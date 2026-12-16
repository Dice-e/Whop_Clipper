Final cleanup pass for Whop Clipper after commit 22bc609. The editing upgrade (Phases 1-4) and the previous cleanup are done and CI is green with lint + npm test + build. Do NOT redo them and do NOT add new features. Fix only the remaining items below, add tests for each, and keep everything else working.

Rules:
- Do not break existing campaigns, clips, publish queue, earnings, MCP tools, or saved settings.
- Migrations must be idempotent and must never lose or silently change existing user data.
- Keep Clean Edit defaults and opt-in advanced edits exactly as they are.
- Run npm run lint and npm test and report the real output. CI must stay green.

1. NEVER RETURN BELOW-MINIMUM CANDIDATES (highest priority)
In autoFindService, candidate length filtering is not strict: it uses a min - 0.15 tolerance, lowers the effective minimum for short videos (max(4, 60% of duration)), and if no candidate meets the valid length, dedupePool falls back to returning snapped candidates anyway. Campaign rules are hard limits, not suggestions.
- Remove the fallback that returns below-minimum candidates. If nothing meets the campaign length bounds, return zero candidates with a clear note explaining why (for example: "No moments met the campaign length of 25-45s. Try lowering the minimum or pick moments manually.").
- Remove the short-video effective-minimum lowering. A short source video does not change campaign rules.
- Remove the min - 0.15 tolerance, or keep at most 0.05s for rounding and document it. A candidate 0.1s under the minimum is still under the minimum.
- Apply the same strict bounds after boundary snapping, not only before it.
- Tests: a video with only short moments returns zero candidates plus the explanatory note; a candidate exactly at the minimum is kept; a candidate 0.1s under is rejected; snapping cannot push a kept candidate below the minimum.

2. CROP MIGRATION MUST RUN ONCE, NOT EVERY STARTUP
The crop_focus_x backfill runs on every startup and matches any clip with crop_focus_x exactly 0.5 and a left/right label, so a clip deliberately centred with the slider while its label stayed left/right flips to 0/1 on restart.
- Gate the backfill behind a one-time migration flag stored in the database (for example a schema_migrations table or a settings key), so it runs exactly once per database.
- After the backfill, keep crop_focus label and crop_focus_x consistent on every write, so the ambiguous state cannot reappear.
- Add the missing migration test: create a database in the old shape with left, centre, and right clips, run migrations, assert x = 0 / 0.5 / 1; run migrations a second time and assert nothing changes; set a clip to x = 0.5 with the slider, restart migrations, assert it stays 0.5.

3. FINAL CHECK DURATION MUST NOT BE TAUTOLOGICAL
The deterministic final check takes expected duration from the export manifest's exportedDurationSeconds. If that value was probed from the output file, the check compares the file against itself and can never fail. Silence-trim duration and subtitle timing accounting is also untested.
- Compute expected duration from the clip plan: (endSeconds - startSeconds), adjusted for silence-trim keep-ranges and key-moment slow-mo when those were applied. Store that planned duration in the manifest at export time, separately from the probed output duration.
- Final check compares probed output duration against planned duration, tolerance 0.5s.
- First-subtitle timing expectation must account for silence trimming: if leading silence was removed, the first caption is expected earlier. Pass the remapped first-speech offset into the check.
- Tests: export a clip, then truncate the MP4 by 2 seconds and assert the final check warns; export with silence trim on and assert duration and subtitle timing checks pass with the correct planned values; a test that passes expectedDuration explicitly must exist for the post-trim case.

4. MANIFEST MUST CONTAIN ALL EXPORT WARNINGS
Only the exportWarnings push sites feed the manifest; other warning collections in the adapter are dropped.
- Merge every warning produced during export into one list before writing the manifest: no audio stream, trim requested but not applied, font fallback to Arial, loudness not applied, overlay missing, and any adapter warnings.
- Deduplicate identical warnings.
- Test: force the Arial fallback (missing fonts dir) and assert the manifest records the fallback font and a warning.

5. MOCK MODE MUST NOT INVENT MEDIA FACTS
Mock probe still defaults to fps 60, 1920x1080, 180s when hints are absent.
- Return clearly-labelled placeholder values only when the UI needs them, and mark the result as mock/estimated in the API response and UI, or return nulls and make the UI handle unknown duration/resolution.
- Never let mock values flow into a real export manifest or final check.

6. SMALL CORRECTNESS ITEMS
- Remove the dead autoSuggestBestClips export from ollamaAi.ts and anything only it used.
- The app assistant reports mutated: false while starting an autoFind job. Report the side effect honestly (mutated: true, or a dedicated startedJob field) so logs and UI state stay truthful.
- The SRT temp file name is deterministic (${base}.srt.tmp), so concurrent exports of the same base can clobber each other. Include a unique suffix (pid + random or timestamp) in temp names for SRT, ASS, hook, and required-text files, and clean them up on failure too.
- README claims exports are written atomically; only the SRT is temp+rename. Either make MP4 and manifest writes atomic the same way (write temp, rename on success), which is preferred, or correct the README wording. Atomic MP4 also prevents a half-written file looking like a finished clip if the app crashes mid-export.

Acceptance criteria:
- Auto-find never returns a clip outside campaign length bounds; zero candidates comes with an explanation, not silent rule-breaking clips.
- Crop migration runs once; deliberate centre framing survives restarts; old left/right framing is preserved.
- Truncating an exported MP4 makes the final check warn on duration.
- Silence-trimmed exports pass duration and subtitle timing checks for the right reason.
- Manifest contains every warning the export produced, including font fallback.
- No dead code, no mislabelled side effects, no temp-file collisions, no README overclaims.
- npm run lint and npm test pass locally and in CI.

When finished, report: files changed, how the migration flag works, test results with real output, and anything you could not fix and why. Do not claim a fix works without a test proving it.
