# Decisions

## 2026-12-30 — HTTPS with verified certificates on every platform

Treat a scheme-less server address as HTTPS, reject HTTP and malformed or credential-bearing URLs before the API key reaches transport, and use Obsidian's native request API without a certificate bypass. Retire the saved desktop bypass, preserving the rest of the settings and sync watermark. The settings and README explain how to configure certificates trusted by the device. This deliberately stops connections to HTTP or untrusted self-signed servers until the server has trusted TLS. Synthetic tests cover migration, URL rejection and no insecure retry; disposable loopback TLS fixtures separately verify trusted, untrusted and hostname-mismatched certificates through the headless stub. Actual Obsidian desktop/mobile acceptance is a separate gate.

## 2026-12-29 — One transcript note at a time, and a memory of notes not yet indexed

A manual import during an auto-sync could create the same note twice, because both looked for it before either wrote it. Transcript writes now queue; digest writes do not. Fetching stays parallel, since a first report can take many seconds. A queue alone is not enough: Obsidian indexes a new note a moment after it is created, so the importer remembers new notes until the index has them.

## 2026-12-29 — Auto-sync measures progress in server time and starts from now

The watermark was this computer's clock compared with the server's `updated_at`, so a fast local clock skipped transcriptions for good. `syncedUpTo` now holds the newest completion the server listed, and `lastSyncAt` only spaces out the polls. Turning auto-sync on, or changing the server URL, clears both and the failed imports waiting for a retry, and the next sync only records where the server is. So a new address for the same server skips what finished since the last sync; import those by hand. Turning it on again used to import everything from the time it was off. An empty reply never moves an existing watermark, or one bad reply would import the history. A new API key keeps the progress, so a key replaced after it expired still catches up. Data saved by 0.2.0 has no server time, so its first sync uses the local one.

## 2026-12-29 — Error logs name the failed step only

An error message can carry a note path, and so a transcript title. The notice on screen still shows it.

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
