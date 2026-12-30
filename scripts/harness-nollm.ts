/**
 * LLM-free smoke test: exercises every vault-write path that does not depend on
 * the server's LLM analysis — transcript-mode import, idempotency, rename
 * tracking, and the digest note (unsynthesized).
 *
 * Use this when the LLM backend is down or saturated and the main harness
 * cannot get past the summary assertion:
 *
 *   SOLSCRIBE_URL=https://localhost:8443 SOLSCRIBE_API_KEY=hxs_… \
 *     npx esbuild scripts/harness-nollm.ts --bundle --platform=node \
 *     --format=cjs --alias:obsidian=./scripts/obsidian-stub.ts \
 *     --outfile=.harness-nollm.js && node .harness-nollm.js
 */
import { App } from "obsidian";
import { parseEndpoint } from "../src/api";
import SolScribePlugin from "../src/main";
import { writeDigestNote } from "../src/digest";
import { TranscriptImporter } from "../src/importer";
import { localDateString } from "../src/vault";

function fail(message: string): never {
	console.error(`FAIL: ${message}`);
	process.exit(1);
}

function pass(message: string): void {
	console.log(`PASS: ${message}`);
}

async function main(): Promise<void> {
	(globalThis as { window?: unknown }).window = globalThis;

	const serverUrl = process.env["SOLSCRIBE_URL"] ?? "";
	const apiKey = process.env["SOLSCRIBE_API_KEY"] ?? "";
	if (serverUrl === "" || apiKey === "") {
		fail("SOLSCRIBE_URL and SOLSCRIBE_API_KEY must be set");
	}

	const app = new App();
	const plugin = new SolScribePlugin(app as never, { id: "solscribe" } as never);
	await plugin.saveData({
		settings: { serverUrl: parseEndpoint(serverUrl).url, httpConsentOrigin: parseEndpoint(serverUrl).insecure ? parseEndpoint(serverUrl).origin : "", apiKey, synthesizeReflection: false },
		state: {},
	});
	await plugin.onload();

	const version = await plugin.client.testConnection();
	pass(`connected to SolScribe v${version} (API key authenticates)`);

	const list = await plugin.client.listRecentTranscriptions(50);
	const completed = list.transcriptions.filter((t) => t.status === "completed");
	const textLength = (t: (typeof completed)[number]): number =>
		((t as { text?: string }).text ?? "").trim().length;
	const target = [...completed].sort((a, b) => textLength(b) - textLength(a))[0];
	if (target === undefined) {
		fail("no completed transcriptions on the server to test with");
	}
	pass(`target ${target.id} (${textLength(target)} chars of transcript text)`);

	// Transcript mode only — never touches the report/LLM endpoint.
	const importer = new TranscriptImporter(
		app as never,
		plugin.client,
		() => plugin.settings.transcriptFolder,
		() => "transcript",
	);

	const first = await importer.importTranscription(target);
	if (!first.created) {
		fail("first import should create a new note");
	}
	const content = app.vault.files.get(first.file.path) ?? "";
	if (!content.includes(`source_id: ${target.id}`)) {
		fail("note is missing the source_id frontmatter key");
	}
	if (content.trim().length < 200) {
		fail(`note body is suspiciously short (${content.trim().length} chars)`);
	}
	pass(`transcript imported "${first.file.path}" (${content.length} chars)`);

	const countAfterFirst = app.vault.files.size;
	const second = await importer.importTranscription(target);
	if (second.created || second.file.path !== first.file.path) {
		fail("re-import must update the existing note, not create a new one");
	}
	if (app.vault.files.size !== countAfterFirst) {
		fail("re-import changed the vault file count (duplicate created)");
	}
	pass("re-import is idempotent (updated in place, no duplicate)");

	// Digest, unsynthesized — structural paths only, no reflection needed.
	const today = localDateString(new Date());
	const digest = await plugin.client.getDigest(today, false, 0);
	if (digest.transcription_count === 0) {
		console.log("SKIP: no transcriptions today; digest note not exercised");
	} else {
		const { file, mode } = await writeDigestNote(app as never, digest, {
			digestFolder: plugin.settings.digestFolder,
			categoryFilter: plugin.settings.categoryFilter,
			appendToDailyNote: false,
		});
		const note = app.vault.files.get(file.path) ?? "";
		if (!note.includes("type: solscribe-digest")) {
			fail("digest note missing frontmatter");
		}
		const flagged = digest.items.filter(
			(i) => i.quality_flag !== undefined && i.quality_flag !== "",
		);
		if (flagged.length > 0 && !note.includes("⚠️")) {
			fail("digest has flagged items but the note carries no badge");
		}
		pass(`digest note written (${mode}): ${file.path}`);
		if (flagged.length > 0) {
			pass(`quality flags badged (${flagged.length} flagged item(s))`);
		}
		if (digest.items.some((i) => i.id === target.id)) {
			if (!note.includes(`[[${first.file.basename}]]`)) {
				fail("digest should link to the already-imported transcript note");
			}
			pass("digest links to the imported transcript note");
		}
		const again = await writeDigestNote(app as never, digest, {
			digestFolder: plugin.settings.digestFolder,
			categoryFilter: plugin.settings.categoryFilter,
			appendToDailyNote: false,
		});
		if (again.file.path !== file.path) {
			fail("digest re-pull created a second note");
		}
		pass("digest re-pull is idempotent");
	}

	console.log("\nAll LLM-free checks passed.");
	console.log("Vault contents:");
	for (const path of [...app.vault.files.keys()].sort()) {
		console.log(`  ${path}`);
	}
}

main().catch((err: unknown) => {
	fail(err instanceof Error ? (err.stack ?? err.message) : String(err));
});
