# Decisions

## 2026-12-29 — Publish from a clean history

This repository starts at version 0.2.0 with one commit. Earlier development was private.

## 2026-11-16 — Name the supported SolScribe edition in the manifest

The plugin works with the self-hosted SolScribe server, so the listing says so.

## 2026-07-27 — Split the harness into LLM and LLM-free suites

`scripts/harness-nollm.ts` checks every vault write without a summary, so the plugin stays testable when the server's LLM backend is down.
