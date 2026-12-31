# Decisions

## 2026-12-30 — Meet the community directory's automated review

The directory scans the manifest, release files, source and build of every version, and errors stop the plugin from being installed. A server address is now checked for control characters without a control-character regular expression, and digest notes are written with `Vault.process`, so text typed into a daily note during a pull is kept. `builtin-modules` is replaced by Node's own list. Obsidian's ESLint rules run in CI but are not dependencies: they bring packages with open advisories. The README states what the server costs and that a new server's self-made certificate is not accepted, because the bypass that hid this is gone. `getSettingDefinitions()` is left for later: its absence is a warning, and it only adds the settings to search on Obsidian 1.13 and later.

## 2026-12-30 — Secure defaults without breaking self-hosted HTTP

New scheme-less addresses default to HTTPS. Explicit self-hosted HTTP remains supported with a persistent risk disclosure and origin-bound consent. Existing explicit HTTP addresses retain their prior choice, while legacy bare addresses are rewritten with their original HTTP scheme and pause for consent. No migration resets sync state, and blocked background operations do not advance it. Save connection settings deliberately rather than on partial input. Obsidian's native transport verifies HTTPS; the unsafe desktop certificate bypass is retired, with a persistent migration warning until a verified test succeeds. Redirect behavior belongs to Obsidian's transport and must not be assumed safe. The README explains risk and migration. The headless harness verifies origin binding, legacy migration and trusted/untrusted/mismatched certificates as well as real loopback HTTP. Native desktop and mobile network policy and redirect behavior remain release validation gates.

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
