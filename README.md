# SolScribe for Obsidian

Pull [SolScribe](https://solscribe.ai) transcripts and daily digests into your vault as Markdown notes.

SolScribe is a self-hosted transcription server (Go + WhisperX). This plugin talks to its REST API and writes vault-ready notes: YAML frontmatter, speaker-attributed timestamped paragraphs and a per-day digest with the LLM reflection narrative up top. All writes go through Obsidian's Vault API, so sync layers like LiveSync see every change.

## Requirements

- A running SolScribe server (v1.7+) reachable from the machine running Obsidian
- An address for that server that your device trusts, or plain HTTP that you allow (see [Which address to use](#which-address-to-use))
- A SolScribe API key (web app → Settings → API Keys); read scope is enough

**Cost:** the plugin is free. The self-hosted SolScribe server is free for personal, non-commercial use; commercial use of the server needs a one-time $49 license. See [solscribe.ai/install](https://www.solscribe.ai/install).

## Install

If SolScribe is listed under Settings → Community plugins → Browse, install it there. To install it by hand:

1. Download `main.js` and `manifest.json` from the [latest release](https://github.com/maverick0628/solscribe-obsidian/releases/latest), or build from source (below).
2. Copy both files into `<your-vault>/.obsidian/plugins/solscribe/`.
3. Reload Obsidian, then enable **SolScribe** under Settings → Community plugins.

## Setup

In the plugin settings, enter your SolScribe server address and read-scope API key, select **Save**, then use **Test** to confirm the connection. A new address without a scheme defaults to HTTPS (e.g. https://solscribe.local:8443).

### Which address to use

A new SolScribe server answers at `https://<server>:8443` with a certificate it makes for itself. A browser lets you accept that certificate; this plugin does not, and iPhones and iPads cannot be set to trust it. Port 8080 only redirects to 8443. So a new server needs one of these first:

- **HTTPS with a certificate your devices trust (recommended).** Put a reverse proxy with a real certificate in front of the server, or give the server your own certificate files with `TLS_CERT_PATH` and `TLS_KEY_PATH`. Then enter the `https://` address that the certificate names.
- **HTTP on a trusted network or VPN.** Start the server with `TLS_ENABLED=false`, enter `http://<server>:8080` and allow HTTP for it as described below.

### HTTP, upgrades and network use

**Self-hosted HTTP is supported.** For a server that only provides HTTP, enter its explicit http:// address, save it, and enable **Allow HTTP for [server origin]**. HTTP is unencrypted: anyone on the network path can read the key or transcripts and alter the responses. Use it only on a trusted LAN or VPN; HTTPS is recommended. Consent applies to the exact scheme, hostname and port, is cleared on an origin change, and can sync with the plugin's settings. Never use the same unencrypted server address on an untrusted network. Use the final server URL; Obsidian manages redirects and the plugin cannot guarantee that a redirected request will not carry the key to its destination. Avoid redirects, especially to a different host or to HTTP.

**Upgrading from 0.2.1:** existing explicit HTTP addresses keep working and display the HTTP warning. Older saved addresses without a scheme meant HTTP; they retain that address and pause until you approve its HTTP origin in settings. Saved credentials, sync watermark, pending imports and imported notes are preserved. HTTPS certificate verification is required. If you previously enabled the desktop self-signed certificate bypass, the server's self-made certificate no longer works: pick one of the two options above, then test the connection. The bypass is retired; the setting displays a warning until a verified HTTPS test succeeds. Mobile support for private CAs or cleartext requests depends on the device and Obsidian's network policy.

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
npm run harness:tls             # loopback HTTP and certificate tests (requires OpenSSL)
```

The harness bundles the plugin with an in-memory Obsidian stub and exercises both commands against a real SolScribe instance:

```bash
SOLSCRIBE_URL=https://your-server:8443 SOLSCRIBE_API_KEY=hxs_... npm run harness
```

The harness defaults a bare server address to HTTPS. Provide the explicit HTTP URL to test a trusted self-hosted HTTP server; the test is authorized to send its supplied key there. For private CA certificates, configure Node trust using NODE_EXTRA_CA_CERTS for the harness process.

If the server's LLM backend is down, `scripts/harness-nollm.ts` covers every write path that doesn't need a summary. Its build-and-run command is in the file header.

`test-vault/` (gitignored) is a ready-made vault for manual testing — open it in Obsidian and the plugin is already installed.

Pull requests also run Obsidian's own [ESLint rules](https://github.com/obsidianmd/eslint-plugin) on the source, the checks its community directory uses.

Releases follow the community-plugin convention: `main.js`, `manifest.json` and `versions.json` at the release root, built by the tag-triggered workflow in `.github/workflows/release.yml`. The workflow signs a build attestation for `main.js` and `manifest.json`, so anyone can check that they were built from this repository.

## License

MIT
