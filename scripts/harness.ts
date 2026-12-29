/**
 * Headless smoke test: loads the plugin against an in-memory vault (see
 * obsidian-stub.ts) and drives both commands against a live SolScribe server.
 *
 *   SOLSCRIBE_URL=https://localhost:8443 SOLSCRIBE_API_KEY=hxs_… npm run harness
 *
 * Verifies: transcript import, import idempotency (re-import updates, never
 * duplicates), and the daily digest note (reflection handling, quality-flag
 * badges, links to imported transcripts).
 */
import { App } from "obsidian";
import SolScribePlugin from "../src/main";
import { SolScribeClient } from "../src/api";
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

async function checkImportNameCollisions(): Promise<void> {
	const app = new App();
	const client = new SolScribeClient(() => ({
		serverUrl: "",
		apiKey: "",
		allowSelfSignedCerts: false,
	}));
	const exportFor = (id: string): string => `---\nsource_id: ${id}\n---\n\nSynthetic transcript ${id}\n`;
	client.exportMarkdown = async (id) => exportFor(id);
	const importer = new TranscriptImporter(app, client, () => "Recordings", () => "transcript");
	const transcript = {
		id: "12345678-first",
		title: "Synthetic long title ".repeat(10),
		duration_seconds: 30,
		status: "completed",
		created_at: "2026-12-19T12:00:00Z",
		updated_at: "2026-12-19T12:00:00Z",
	};
	const first = await importer.importTranscription(transcript);
	const otherIds = ["12345678-second", "12345678-third"];
	const paths = new Set([first.file.path]);
	for (const id of otherIds) {
		const item = { ...transcript, id };
		const imported = await importer.importTranscription(item);
		if (!imported.created || paths.has(imported.file.path)) {
			fail("a long title collision must create a distinct note");
		}
		if (imported.file.basename.length > 120) {
			fail("a collision suffix must fit within the note name limit");
		}
		paths.add(imported.file.path);
		const reimported = await importer.importTranscription(item);
		if (reimported.created || reimported.file.path !== imported.file.path) {
			fail("re-import must preserve the collision-safe note path");
		}
	}
	const actual = [...app.vault.files.values()].sort();
	const expected = [transcript.id, ...otherIds].map(exportFor).sort();
	if (actual.length !== expected.length || actual.some((content, index) => content !== expected[index])) {
		fail("importing colliding names must preserve each transcript's contents");
	}
	pass("long titles and repeated ID prefixes preserve each transcript note");
}

async function main(): Promise<void> {
	await checkImportNameCollisions();
	if (process.argv.includes("--synthetic")) {
		return;
	}

	// The plugin calls window.setInterval in onload; alias window in node.
	(globalThis as { window?: unknown }).window = globalThis;

	const serverUrl = process.env["SOLSCRIBE_URL"] ?? "";
	const apiKey = process.env["SOLSCRIBE_API_KEY"] ?? "";
	if (serverUrl === "" || apiKey === "") {
		fail("SOLSCRIBE_URL and SOLSCRIBE_API_KEY must be set");
	}

	const app = new App();
	const plugin = new SolScribePlugin(app as never, { id: "solscribe" } as never);
	let noteContent = "summary";
	await plugin.saveData({
		settings: { serverUrl, apiKey, synthesizeReflection: false, noteContent },
		state: {},
	});
	await plugin.onload();

	// --- connection ---
	const version = await plugin.client.testConnection();
	pass(`connected to SolScribe v${version} (API key authenticates)`);

	// --- transcript import ---
	const list = await plugin.client.listRecentTranscriptions(50);
	const completed = list.transcriptions.filter((t) => t.status === "completed");
	if (completed.length === 0) {
		fail("no completed transcriptions on the server to test with");
	}
	// Pick the transcript with the most actual speech, preferring unflagged ones.
	// "Unflagged" alone is not enough: near-silent captures (a 2-minute recording
	// yielding two words) routinely dodge the quality flags, and the server
	// rightly declines to analyze them — which would read as a plugin failure.
	// The list response carries a ~300-char preview of each transcript's text.
	// That is only a relative signal, but it separates the cases that matter:
	// silent captures land in single digits, real ones hit the preview cap.
	const textLength = (t: (typeof completed)[number]): number =>
		((t as { text?: string }).text ?? "").trim().length;
	const byContent = [...completed].sort((a, b) => textLength(b) - textLength(a));
	const target =
		byContent.find(
			(t) =>
				(t.quality_flag === undefined || t.quality_flag === "") &&
				textLength(t) > 0,
		) ??
		byContent[0];
	if (target === undefined) {
		fail("unreachable: completed list is non-empty");
	}
	if (textLength(target) === 0) {
		fail("no completed transcription on the server has any text to analyze");
	}
	console.log(
		`Target: ${target.id} (${textLength(target)} chars of transcript text)`,
	);

	const importer = new TranscriptImporter(
		app as never,
		plugin.client,
		() => plugin.settings.transcriptFolder,
		() => noteContent as "summary" | "transcript" | "both",
	);

	// --- summary mode (the default) ---
	const first = await importer.importTranscription(target);
	if (!first.created) {
		fail("first import should create a new note");
	}
	const content = app.vault.files.get(first.file.path) ?? "";
	if (!content.includes(`source_id: ${target.id}`)) {
		fail("summary note is missing the source_id frontmatter key");
	}
	if (!content.includes("type: solscribe-summary")) {
		fail("summary note is missing the solscribe-summary type");
	}
	if (first.summaryUnavailable) {
		// The note rendered correctly — the server just had no analysis to put in
		// it. With a content-bearing target chosen above, that points upstream of
		// the plugin: the server's LLM call failed or timed out (LLM_TIMEOUT
		// defaults to 120s) and it returned its "AI analysis unavailable." stub.
		fail(
			`server returned no analysis for ${target.id}, which has ` +
				`${textLength(target)} chars of text. Check the LLM backend ` +
				`(GET /v1/models responding is not proof — try a chat completion).`,
		);
	}
	if (!content.includes("## Key points")) {
		fail("summary note has no Key points section");
	}
	pass(`summary imported "${first.file.path}" with key points`);

	const fileCountAfterFirst = app.vault.files.size;
	const second = await importer.importTranscription(target);
	if (second.created || second.file.path !== first.file.path) {
		fail("re-import must update the existing note, not create a new one");
	}
	if (app.vault.files.size !== fileCountAfterFirst) {
		fail("re-import changed the vault file count (duplicate created)");
	}
	pass("re-import is idempotent (updated in place, no duplicate)");

	// --- switching to transcript mode updates in place, no duplicate ---
	noteContent = "transcript";
	const switched = await importer.importTranscription(target);
	if (switched.created || switched.file.path !== first.file.path) {
		fail("mode switch must update the same note, keyed on source_id");
	}
	const transcriptContent = app.vault.files.get(switched.file.path) ?? "";
	if (!transcriptContent.includes(`source_id: ${target.id}`)) {
		fail("transcript note lost the source_id key");
	}
	pass("mode switch (summary → transcript) updates in place");
	noteContent = "summary";

	// --- daily digest ---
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
		const flaggedItems = digest.items.filter(
			(i) => i.quality_flag !== undefined && i.quality_flag !== "",
		);
		if (flaggedItems.length > 0 && !note.includes("⚠️")) {
			fail("digest has flagged items but the note carries no badge");
		}
		if (!note.includes(`[[${first.file.basename}]]`) &&
			digest.items.some((i) => i.id === target.id)) {
			fail("digest should link to the already-imported transcript note");
		}
		pass(`digest note written (${mode}): ${file.path}`);
		if (flaggedItems.length > 0) {
			pass(`quality flags badged (${flaggedItems.length} flagged item(s))`);
		}

		// Idempotent re-pull.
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

	console.log("\nAll harness checks passed.");
	console.log("Vault contents:");
	for (const path of [...app.vault.files.keys()].sort()) {
		console.log(`  ${path}`);
	}
}

main().catch((err: unknown) => {
	fail(err instanceof Error ? (err.stack ?? err.message) : String(err));
});
