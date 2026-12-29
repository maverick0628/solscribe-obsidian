# Decisions

## 2026-12-29 — Persist auto-sync retries independently of the watermark

Compare update timestamps as instants, including timezone offsets. Keep failed import IDs in saved plugin state so advancing the watermark or reloading cannot drop them. Retry once per sync interval without a retry limit while the ID remains in the newest-50 response, removing it on success or when it leaves the response.

## 2026-12-29 — Own only the marked transcript body

Keep new-note frontmatter first and manage imported body text between `%% solscribe-transcript:start %%` and `%% solscribe-transcript:end %%`. Re-import preserves all existing frontmatter and surrounding text. Legacy notes keep their entire text and receive one appended managed section. Preserve a populated section when analysis is unavailable, while still reporting `summaryUnavailable`.

## 2026-12-29 — Publish from a clean history

This repository starts at version 0.2.0 with one commit. Earlier development was private.

## 2026-11-16 — Name the supported SolScribe edition in the manifest

The plugin works with the self-hosted SolScribe server, so the listing says so.

## 2026-07-27 — Split the harness into LLM and LLM-free suites

`scripts/harness-nollm.ts` checks every vault write without a summary, so the plugin stays testable when the server's LLM backend is down.
