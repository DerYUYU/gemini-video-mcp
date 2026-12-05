# Changelog

## 0.2.0 (2026-12-05)

A rework of the whole server. The tools keep their names and existing calls
keep working.

### Quality
- New parameter `qualitaet` with two model chains. `gruendlich` is the new
  default: `gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-3.6-flash`,
  `gemini-3.5-flash-lite` with `thinking_level: high`. `schnell` starts with
  `gemini-3.6-flash` at `medium` and uses fewer tokens.
- An answer for which the model did not actually watch the video (no video
  tokens) is retried once with an explicit instruction to watch it, and
  otherwise returned as the error `video_nicht_angesehen` instead of a made-up
  analysis.
- Answers come in the language of the question.

### Reliability
- Errors are told apart: overload, per-minute and daily limits, a limit of 0
  on the free tier, removed models, access problems, empty answers. Models
  that hit their daily limit are skipped until the quota resets.
- Each attempt has its own timeout (`GEMINI_TIMEOUT_MS`, default 7 min), the
  whole call has a total budget counted from its start
  (`GEMINI_GESAMT_TIMEOUT_MS`, default 15 min). Cancelling a call stops the
  whole chain.
- At most two Gemini requests run at the same time, further ones wait and
  report that as progress.
- More robust yt-dlp downloads, `/share/` links are resolved, Instagram copies
  are reused for 50 minutes.
- The response header lists every attempt with model, result and duration.

### New
- Tool `video_status` (read-only): `status` of a local file's copy, `list` of
  all copies this server made, `diagnose` for model chains, key and yt-dlp
  without using analysis quota.
- `manage_local_video` with `action: "delete_all"` removes only this server's
  own copies.
- `detail: "mittel"`, `fps`, follow-up questions on the same video, short
  clips up to 60 s analysed directly.
- Clearer input checks: relative paths, `file://`, missing scheme, `/clip/`
  links, `t=` start times.
- `scripts/messen.mjs` and `docs/messungen.md` for token and time
  measurements.

### Maintenance
- `@google/genai` 2.32 and `@modelcontextprotocol/sdk` 1.32.2.
- Test suite with `node:test` against a local Gemini stand-in (105 tests).

### Upgrading
- Remove `GEMINI_MODEL` from your `.env` unless you want to change the first
  model of the `schnell` chain. An old `GEMINI_TIMEOUT_MS` now applies to each
  attempt, not to the whole call; remove it to use the defaults.
- Restart the MCP server in your client (in Claude Code: `/mcp`, reconnect),
  otherwise the old tool descriptions stay active.

## 0.1.0 (2026-10-27)

- Analyse public YouTube videos with Gemini (vision and audio), modes
  `auto`, `agentic` and `static`.
- Instagram videos via yt-dlp download and the Gemini Files API.
- Your own video files by local path, kept at Google for 48 hours for
  follow-up questions (`manage_local_video`).
- Automatic model fallback on 429 and 503, retries on short network errors.
