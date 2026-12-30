# SolScribe for Obsidian

Pull [SolScribe](https://solscribe.ai) transcripts and daily digests into your vault as Markdown notes.

SolScribe is a self-hosted transcription server (Go + WhisperX). This plugin talks to its REST API and writes vault-ready notes: YAML frontmatter, speaker-attributed timestamped paragraphs and a per-day digest with the LLM reflection narrative up top. All writes go through Obsidian's Vault API, so sync layers like LiveSync see every change.

## Requirements

- A running SolScribe server (v1.7+) reachable from the machine running Obsidian
- A SolScribe API key (web app → Settings → API Keys); read scope is enough

## Install

Not yet in the community plugin directory. Until then:

1. Download `main.js` and `manifest.json` from the [latest release](https://github.com/maverick0628/solscribe-obsidian/releases/latest), or build from source (below).
2. Copy both files into `<your-vault>/.obsidian/plugins/solscribe/`.
3. Reload Obsidian, then enable **SolScribe** under Settings → Community plugins.

## Setup

In the plugin settings, enter the HTTPS server URL (e.g. https://solscribe.local:8443) and a read-scope API key, then hit **Test** to confirm the connection. A URL without a scheme defaults to HTTPS. Explicit HTTP is rejected before the API key is sent.

**Certificate verification is required on desktop and mobile.** Configure an HTTPS reverse proxy or a certificate issued by a CA that your device and Obsidian trust, whose name matches the server URL. If you used the old self-signed certificate bypass in 0.2.1, that setting is retired; existing settings and imported notes are kept, but the connection will fail until trusted HTTPS is available. Do not disable certificate checks or switch to HTTP. Use the final HTTPS API endpoint, not a URL that redirects to HTTP or another host. After configuring the certificate, test the connection again.

**Network use:** the plugin contacts the SolScribe server URL you configure to authenticate and retrieve transcripts, reports and digests; auto-sync and digest polling are opt-in. Imported notes are written through Obsidian's Vault API.

Everything else has sensible defaults: transcript folder, digest folder, minimum score, category filter and the automation toggles described below.

## Commands

**Import transcript** — pick from your 50 most recent completed transcriptions and write one as a note. By default the note holds the LLM **summary** — a 2-3 sentence overview plus key points, decisions and follow-ups — not the raw transcript. Switch this with the **Note content** setting: Summary (default), Full transcript, or both (summary first, transcript under a heading). Imports are idempotent: each note carries the transcription id in its `source_id` frontmatter, so re-importing — including after switching content mode — updates that note in place even if you renamed or moved it.

New notes keep YAML frontmatter first and place the imported body between `%% solscribe-transcript:start %%` and `%% solscribe-transcript:end %%`. Re-import replaces only the text between these markers, preserving text above and below and all existing frontmatter, including the plugin’s own keys. Notes without a complete pair of markers, such as those from 0.2.0 or earlier, keep their full original text: the first re-import appends one marked section; later imports replace that section. If the server has no analysis, a marked section that already has content is kept and the import still reports that the summary is unavailable.

The summary comes from the server's report endpoint, which generates it on first request (a few seconds per transcript). Silent or flagged captures often have no meaningful summary; those notes say so instead of leaving a blank.

**Pull daily digest (today / yesterday)** — fetch the day's digest and write it as one note per day in the digest folder, reflection narrative first, then the item list. Items that already exist in your vault become wikilinks. Items the hallucination detector flagged get a warning badge and their flag name; the server already excludes them from the reflection.

With **Append to daily note** enabled, the digest lands in that day's daily note instead, inside a marker-delimited section that repeated pulls replace rather than stack. If the daily note doesn't exist yet, the plugin falls back to a standalone digest note.

## Automation (opt-in)

**Auto-pull daily digest** — once per day, after the hour you choose, the plugin pulls yesterday's digest. Yesterday, because that's a complete day — the same window the server's scheduled digest webhook uses.

**Auto-sync new transcriptions** — polls on your chosen interval and imports transcriptions completed since the last sync. Enabling it starts from now, and so does changing the server URL: what is already on the server at the first sync is not imported, and earlier failed imports are dropped. Optionally skip quality-flagged transcriptions entirely. New means newer than the server's own timestamps from the previous sync, so a wrong clock on this computer does not matter. The first sync after an update from 0.2.0 is the one exception: it uses the saved local time. Failed imports are saved for retry even after the sync watermark advances or the plugin reloads. They retry once per configured sync interval without a retry limit while the server’s newest-50 list still contains them, and are forgotten when they succeed or leave that list.

## Filters

- **Minimum score** is passed to the digest endpoint server-side.
- **Category filter** applies to digest items client-side (the transcription list API doesn't expose categories).

## Development

```bash
npm install
npm run build        # strict tsc + esbuild → main.js
npm run typecheck    # src plus the harness
npm run harness      # headless smoke test against a live server
npm run harness -- --synthetic   # the offline checks only; CI runs these
npm run harness:tls             # loopback certificate tests (requires OpenSSL)
```

The harness bundles the plugin with an in-memory Obsidian stub and exercises both commands against a real SolScribe instance:

```bash
SOLSCRIBE_URL=https://your-server:8443 SOLSCRIBE_API_KEY=hxs_... npm run harness
```

If the server's LLM backend is down, `scripts/harness-nollm.ts` covers every write path that doesn't need a summary. Its build-and-run command is in the file header.

`test-vault/` (gitignored) is a ready-made vault for manual testing — open it in Obsidian and the plugin is already installed.

Releases follow the community-plugin convention: `main.js`, `manifest.json` and `versions.json` at the release root, built by the tag-triggered workflow in `.github/workflows/release.yml`.

## License

MIT
