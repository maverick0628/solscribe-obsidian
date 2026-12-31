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
import { setRequestUrlMock, type RequestUrlParam } from "./obsidian-stub";
import SolScribePlugin from "../src/main";
import { parseEndpoint, SolScribeClient } from "../src/api";
import { writeDigestNote } from "../src/digest";
import { TranscriptImporter } from "../src/importer";
import { REPORT_UNAVAILABLE, type TranscriptionSummary } from "../src/types";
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
		httpConsentOrigin: "",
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
	const expected = [transcript.id, ...otherIds].map((id) =>
		`---\nsource_id: ${id}\n---\n%% solscribe-transcript:start %%\n\nSynthetic transcript ${id}\n%% solscribe-transcript:end %%\n`,
	).sort();
	if (actual.length !== expected.length || actual.some((content, index) => content !== expected[index])) {
		fail("importing colliding names must preserve each transcript's contents");
	}
	pass("long titles and repeated ID prefixes preserve each transcript note");
}

const START = "%% solscribe-transcript:start %%";
const END = "%% solscribe-transcript:end %%";

function syntheticTranscript(id: string): TranscriptionSummary {
	return {
		id, title: `Synthetic ${id}`, duration_seconds: 30, status: "completed",
		created_at: "2026-12-19T12:00:00Z", updated_at: "2026-12-19T17:31:00Z",
	};
}

function syntheticPlugin(app = new App()): SolScribePlugin {
	const plugin = new SolScribePlugin(app, { id: "solscribe" });
	plugin.settings.autoSyncEnabled = true;
	plugin.settings.serverUrl = "https://synthetic.example.invalid";
	plugin.settings.apiKey = "synthetic-read-key";
	plugin.settings.noteContent = "transcript";
	plugin.client.exportMarkdown = async (id) => `---\nsource_id: ${id}\n---\nSynthetic body ${id}\n`;
	return plugin;
}

// Exercise the real background scheduling gate without exposing it in the plugin API.
function autoSync(plugin: SolScribePlugin): Promise<void> {
	return (plugin as unknown as { maybeAutoSync(): Promise<void> }).maybeAutoSync();
}

async function checkSyncTimestampOffsets(): Promise<void> {
	const app = new App();
	const plugin = syntheticPlugin(app);
	plugin.state.lastSyncAt = "2026-12-19T17:00:00.000Z";
	const newer = { ...syntheticTranscript("offset-new"), updated_at: "2026-12-19T12:31:00-05:00" };
	const older = { ...syntheticTranscript("offset-old"), updated_at: "2026-12-19T11:59:00-05:00" };
	plugin.client.listRecentTranscriptions = async () => ({
		transcriptions: [newer, older], total: 2, page: 1, limit: 50, total_pages: 1,
	});
	await autoSync(plugin);
	const notes = [...app.vault.files.values()];
	if (notes.length !== 1 || !notes[0]?.includes("source_id: offset-new")) {
		fail("auto-sync must compare timestamp instants across timezone offsets");
	}
	pass("auto-sync imports a newer offset timestamp and skips an older one");
}

async function checkSyncRetries(): Promise<void> {
	const app = new App();
	let plugin = syntheticPlugin(app);
	plugin.state.lastSyncAt = "2026-12-19T17:00:00.000Z";
	const item = syntheticTranscript("retry");
	let attempts = 0;
	let shouldFail = true;
	const configure = (): void => {
		plugin.client.listRecentTranscriptions = async () => ({
			transcriptions: [item], total: 1, page: 1, limit: 50, total_pages: 1,
		});
		plugin.client.exportMarkdown = async (id) => {
			attempts++;
			if (shouldFail) throw new Error("Synthetic import failure");
			return `---\nsource_id: ${id}\n---\nRecovered synthetic transcript\n`;
		};
	};
	configure();
	const realNow = Date.now;
	try {
		for (let interval = 0; interval < 8; interval++) {
			const due = Date.parse(plugin.state.lastSyncAt) + plugin.settings.autoSyncIntervalMinutes * 60_000;
			Date.now = () => due;
			await autoSync(plugin);
			if (attempts !== interval + 1) fail("failed imports must retry once every interval without a retry limit");
			Date.now = () => Date.parse(plugin.state.lastSyncAt) + 1;
			await autoSync(plugin);
			if (attempts !== interval + 1) fail("failed imports must not retry before the interval");
			if (interval === 0) {
				if (Date.parse(plugin.state.lastSyncAt) <= Date.parse(item.updated_at)) fail("retry test must sync after the failed item's update time");
				const saved: unknown = JSON.parse(JSON.stringify(await plugin.loadData()));
				plugin = syntheticPlugin(app);
				await plugin.saveData(saved);
				await plugin.loadPluginData();
				configure();
			}
		}
		shouldFail = false;
		Date.now = () => Date.parse(plugin.state.lastSyncAt) + plugin.settings.autoSyncIntervalMinutes * 60_000;
		await autoSync(plugin);
		if (attempts !== 9 || app.vault.files.size !== 1 || plugin.state.pendingImportIds.length !== 0) {
			fail("successful retry must import and forget the pending ID after reload");
		}
		await plugin.loadPluginData();
		await autoSync(plugin);
		if (attempts !== 9) fail("successful retries must not be imported again past the watermark");
	} finally {
		Date.now = realNow;
	}
	pass("failed auto-imports persist across reload, retry each interval without a limit, and clear on success");
}

async function checkMarkedReimport(): Promise<void> {
	for (const mode of ["summary", "transcript", "both"] as const) {
		const app = new App();
		const plugin = syntheticPlugin(app);
		let text = "Original synthetic content";
		plugin.client.exportMarkdown = async () => `---\nsource_id: marked\n---\n${text}\n`;
		plugin.client.getReport = async () => ({
			id: "report", transcription_id: "marked", summary: text, key_points: [],
			decisions: [], follow_ups: [], llm_model: "synthetic", generated_at: "2026-12-19T17:31:00Z",
		});
		const importer = new TranscriptImporter(app, plugin.client, () => "Recordings", () => mode);
		const item = syntheticTranscript("marked");
		const first = await importer.importTranscription(item);
		const original = await app.vault.read(first.file);
		const marker = original.indexOf(START);
		if (!original.startsWith("---\n") || marker < original.indexOf("\n---\n") ||
			!original.slice(marker, original.indexOf(END)).includes(text) || !original.endsWith(`${END}\n`)) {
			fail(`${mode}: new notes must keep frontmatter first and wrap the entire body`);
		}
		const front = "---\nsource_id: marked\ncustom_key: keep me\ntitle: User title\ndate: 2026-12-01\nllm_model: User model\ntype: user-type\n---\n";
		const prefix = front + "User text above\n";
		const suffix = "\nUser text below\n";
		await app.vault.modify(first.file, prefix + original.slice(marker) + suffix);
		text = "Updated synthetic content";
		await importer.importTranscription({ ...item, title: "Changed server title" });
		const expected = prefix + `${START}\n` +
			(mode === "transcript" ? `${text}\n` : `# Changed server title\n\n${text}\n` +
				(mode === "both" ? `\n## Transcript\n\n${text}\n` : "")) + `${END}\n` + suffix;
		if (await app.vault.read(first.file) !== expected) fail(`${mode}: re-import must replace only the marked body and preserve all frontmatter`);
	}
	pass("all content modes wrap new bodies and re-import preserves frontmatter and surrounding text");
}

async function checkLegacyReimport(): Promise<void> {
	const app = new App();
	const plugin = syntheticPlugin(app);
	const importer = new TranscriptImporter(app, plugin.client, () => "Recordings", () => "transcript");
	const item = syntheticTranscript("legacy");
	const legacy = "---\nsource_id: legacy\ncustom: preserved\n---\nOld synthetic body and user text";
	const file = await app.vault.create("Older note.md", legacy);
	await importer.importTranscription(item);
	const first = await app.vault.read(file);
	if (first !== legacy + `\n\n${START}\nSynthetic body legacy\n${END}\n`) fail("legacy import must preserve the full old note and append one marked section");
	plugin.client.exportMarkdown = async () => "---\nsource_id: legacy\n---\nReplacement body\n";
	await importer.importTranscription(item);
	if (await app.vault.read(file) !== legacy + `\n\n${START}\nReplacement body\n${END}\n` || app.vault.files.size !== 1) {
		fail("second legacy re-import must replace the appended section without adding another");
	}
	pass("legacy notes retain their full text and gain exactly one replaceable section");
}

async function checkUnavailableSummary(): Promise<void> {
	for (const mode of ["summary", "both"] as const) {
		const app = new App();
		const plugin = syntheticPlugin(app);
		let summary = "Useful synthetic summary";
		plugin.client.getReport = async () => ({
			id: "report", transcription_id: "summary", summary, key_points: [], decisions: [],
			follow_ups: [], llm_model: "synthetic", generated_at: "2026-12-19T17:31:00Z",
		});
		const importer = new TranscriptImporter(app, plugin.client, () => "Recordings", () => mode);
		const item = syntheticTranscript("summary");
		const first = await importer.importTranscription(item);
		const good = await app.vault.read(first.file);
		summary = REPORT_UNAVAILABLE;
		const result = await importer.importTranscription(item);
		if (!result.summaryUnavailable || await app.vault.read(first.file) !== good) fail(`${mode}: unavailable analysis must report its status and preserve existing content`);
	}
	pass("unavailable analysis preserves existing marked content and reports summaryUnavailable");
}

async function checkDamagedMarkers(): Promise<void> {
	const front = "---\nsource_id: damaged\n---\n";
	const cases = {
		"end marker deleted": `${front}${START}\nOld body\nMy notes\n`,
		"start marker deleted": `${front}Old body\n${END}\nMy notes\n`,
		"markers reversed": `${front}${END}\nOld body\n${START}\nMy notes\n`,
	};
	for (const [name, damaged] of Object.entries(cases)) {
		const app = new App();
		const plugin = syntheticPlugin(app);
		let text = "First";
		plugin.client.exportMarkdown = async () => `${front}${text}\n`;
		const importer = new TranscriptImporter(app, plugin.client, () => "Recordings", () => "transcript");
		const file = await app.vault.create("Damaged note.md", damaged);
		for (text of ["First", "Second", "Third"]) {
			await importer.importTranscription(syntheticTranscript("damaged"));
			if (await app.vault.read(file) !== `${damaged}\n${START}\n${text}\n${END}\n`) {
				fail(`${name}: re-import must keep every line and manage one new section`);
			}
		}
	}
	pass("damaged markers never cost note text, however often the note is re-imported");
}

async function checkMarkerTextInBody(): Promise<void> {
	const app = new App();
	const plugin = syntheticPlugin(app);
	plugin.client.exportMarkdown = async () => `---\nsource_id: quoted\n---\nBefore ${END} middle ${START} after\n`;
	const importer = new TranscriptImporter(app, plugin.client, () => "Recordings", () => "transcript");
	const { file } = await importer.importTranscription(syntheticTranscript("quoted"));
	const first = await app.vault.read(file);
	await importer.importTranscription(syntheticTranscript("quoted"));
	if (await app.vault.read(file) !== first || first.split(START).length !== 2 || first.split(END).length !== 2) {
		fail("marker text inside an imported body must not act as a marker");
	}
	pass("marker text inside an imported body stays plain text");
}

async function checkSyncState(): Promise<void> {
	const plugin = syntheticPlugin();
	// Data saved by 0.2.0, before pendingImportIds existed.
	await plugin.saveData({ settings: plugin.settings, state: { lastSyncAt: "2026-12-19T17:00:00.000Z", lastDigestAutoPullDate: "" } });
	await plugin.loadPluginData();
	const undated = { ...syntheticTranscript("undated"), updated_at: "" };
	let listed = [syntheticTranscript("gone"), undated];
	const attempts: string[] = [];
	plugin.client.listRecentTranscriptions = async () => ({
		transcriptions: listed, total: listed.length, page: 1, limit: 50, total_pages: 1,
	});
	plugin.client.exportMarkdown = async (id) => {
		attempts.push(id);
		throw new Error("Synthetic import failure");
	};
	await autoSync(plugin);
	if (attempts.join() !== "gone" || plugin.state.pendingImportIds.join() !== "gone") {
		fail("0.2.0 data must sync, and an item without a date must not be imported every interval");
	}
	listed = [];
	plugin.state.lastSyncAt = "2026-12-19T17:00:00.000Z";
	await autoSync(plugin);
	if (plugin.state.pendingImportIds.length !== 0) fail("an ID that left the newest-50 list must be forgotten");
	pass("0.2.0 plugin data loads, undated items are skipped and unlisted failures are forgotten");
}

async function checkSimultaneousImports(): Promise<void> {
	const app = new App();
	// Obsidian indexes a new note a moment after it is created.
	const indexed = app.metadataCache.getFileCache.bind(app.metadataCache);
	let indexing = true;
	app.metadataCache.getFileCache = (file) => (indexing ? null : indexed(file));
	const plugin = syntheticPlugin(app);
	const importer = new TranscriptImporter(app, plugin.client, () => "Recordings", () => "transcript");
	const item = syntheticTranscript("twice");
	const sameName = { ...syntheticTranscript("other"), title: item.title };
	const results = await Promise.all([item, item, sameName].map((t) => importer.importTranscription(t)));
	if (app.vault.files.size !== 2 || results.filter((r) => r.created).length !== 2) {
		fail("simultaneous imports must create one note for each transcript");
	}
	await importer.importTranscription(item);
	if (app.vault.files.size !== 2) fail("a re-import before the note is indexed must update it");
	const first = results[0];
	if (first === undefined) fail("missing import result");
	app.vault.files.delete(first.file.path);
	const third = { ...syntheticTranscript("third"), title: item.title };
	if ((await importer.importTranscription(third)).file.path !== first.file.path) fail("the freed name must be used again");
	if (!(await importer.importTranscription(item)).created) fail("a deleted note must be created again, not written over the one that took its name");
	indexing = false;
	if ((await importer.importTranscription(item)).created) fail("an indexed note must be updated in place");
	plugin.client.exportMarkdown = async () => { throw new Error("Synthetic import failure"); };
	await importer.importTranscription(item).catch(() => undefined);
	app.vault.create = async () => { throw new Error("Synthetic write failure"); };
	plugin.client.exportMarkdown = async (id) => `---\nsource_id: ${id}\n---\nBody\n`;
	await importer.importTranscription(syntheticTranscript("unwritable")).catch(() => undefined);
	if ((await importer.importTranscription(item)).created) fail("a failed import must not block the next one");
	pass("simultaneous imports and late indexing never create a second note");
}

async function checkSyncStart(): Promise<void> {
	const at = (minute: number): string => `2026-12-19T17:${String(minute).padStart(2, "0")}:00.000Z`;
	const item = (id: string, minute: number, status = "completed"): TranscriptionSummary =>
		({ ...syntheticTranscript(id), status, updated_at: at(minute) });
	const app = new App();
	let plugin = syntheticPlugin(app);
	let listed: TranscriptionSummary[] = [];
	const configure = (): void => {
		plugin.client.listRecentTranscriptions = async () => ({
			transcriptions: listed, total: listed.length, page: 1, limit: 50, total_pages: 1,
		});
	};
	configure();
	const expect = (ids: string, message: string): void => {
		const found = [...app.vault.files.values()].map((c) => /source_id: (.*)/.exec(c)?.[1]).sort().join();
		if (found !== ids) fail(`${message} (found: ${found})`);
	};
	const realNow = Date.now;
	// This computer runs two hours ahead of the server.
	let local = Date.parse("2026-12-19T19:00:00.000Z");
	Date.now = () => local;
	const tick = async (): Promise<void> => {
		local += plugin.settings.autoSyncIntervalMinutes * 60_000;
		await autoSync(plugin);
		plugin.state.lastSyncAt = new Date(local).toISOString();
	};
	try {
		listed = [item("old", 5)];
		plugin.resetSync();
		await tick();
		expect("", "enabling auto-sync must not import history");
		listed = [item("running", 30, "processing"), item("a", 20), ...listed];
		await tick();
		expect("a", "a finished transcript must import when the local clock is ahead");
		const saved: unknown = JSON.parse(JSON.stringify(await plugin.loadData()));
		plugin = syntheticPlugin(app);
		await plugin.saveData(saved);
		await plugin.loadPluginData();
		configure();
		listed = [item("running", 25), ...listed.slice(1)];
		await tick();
		expect("a,running", "an unfinished transcript must not advance the watermark");
		// The computer's clock is corrected backwards.
		local = Date.parse("2026-12-19T17:40:00.000Z");
		listed = [item("b", 41), ...listed];
		await autoSync(plugin);
		expect("a,b,running", "a clock set back must not pause auto-sync");
		const all = listed;
		listed = [];
		await tick();
		listed = all;
		await tick();
		expect("a,b,running", "one empty reply must not import history");
		listed = [item("while-off", 45), ...all];
		plugin.resetSync();
		await tick();
		expect("a,b,running", "enabling auto-sync again must start from now");
		listed = [item("c", 46), ...listed];
		await tick();
		expect("a,b,c,running", "auto-sync must go on after a restart from now");
		// A sync that is still running when the server changes.
		plugin.client.listRecentTranscriptions = async () => {
			plugin.resetSync();
			return { transcriptions: listed, total: listed.length, page: 1, limit: 50, total_pages: 1 };
		};
		await tick();
		if (plugin.state.syncedUpTo !== "") fail("a running sync must not write progress for the new server");

		listed = [];
		plugin.resetSync();
		configure();
		await tick();
		listed = [item("first", 10)];
		await tick();
		expect("a,b,c,first,running", "the first transcript on an empty server must import");
		plugin.resetSync();
		listed = [item("begun", 50, "processing")];
		await tick();
		listed = [item("begun", 51)];
		await tick();
		expect("a,b,begun,c,first,running", "a transcript in progress at the start must import when it is done");
	} finally {
		Date.now = realNow;
	}
	pass("auto-sync starts from now and follows server time, whatever the local clock says");
}

async function checkQuietLogs(): Promise<void> {
	const plugin = syntheticPlugin();
	const logged: string[] = [];
	const realError = console.error;
	console.error = (...parts: unknown[]) => void logged.push(parts.map(String).join(" "));
	try {
		const failing = async (): Promise<never> => { throw new Error("open '/vault/Private title.md'"); };
		plugin.client.listRecentTranscriptions = failing;
		plugin.client.getDigest = failing;
		await autoSync(plugin);
		const hidden = plugin as unknown as { pullDigest(day: Date): Promise<void>; pickAndImportTranscript(): Promise<void> };
		await hidden.pullDigest(new Date());
		await hidden.pickAndImportTranscript();
	} finally {
		console.error = realError;
	}
	if (logged.length !== 3 || logged.some((line) => line.includes("Private"))) fail("logs must name the failed step and nothing else");
	pass("error logs never carry a note path or title");
}

async function checkDailyNoteDigest(): Promise<void> {
	const app = new App();
	const path = "2026-12-29.md";
	await app.vault.create(path, "Morning notes\n");
	const digest = {
		date: "2026-12-29", generated_at: "2026-12-29T23:00:00Z",
		transcription_count: 0, total_duration_seconds: 0, items: [],
	};
	const options = { digestFolder: "Digests", categoryFilter: "", appendToDailyNote: true };
	for (const typed of ["typed during the first pull", "typed during the second pull"]) {
		const pull = writeDigestNote(app, { ...digest, reflection: `Reflection before ${typed}` }, options);
		app.vault.files.set(path, `${app.vault.files.get(path) ?? ""}${typed}\n`);
		const { mode } = await pull;
		const note = app.vault.files.get(path) ?? "";
		if (mode !== "daily-note" || !note.startsWith("Morning notes\n") || !note.includes(typed)) {
			fail("a digest pull must keep text that reaches the daily note while it runs");
		}
		if (!note.includes(`Reflection before ${typed}`) || note.split("## SolScribe Digest").length !== 2) {
			fail("repeated pulls must replace the one digest section");
		}
	}
	if (!(app.vault.files.get(path) ?? "").includes("typed during the first pull")) fail("the second pull must keep earlier text");
	pass("a digest in the daily note keeps text typed while it is pulled, and stays one section");
}

function checkAddressCharacters(): void {
	for (const char of ["\u0000", "\u0007", "\u001f", "\u007f", "\t", "\n", " ", "\\", "?", "#"]) {
		let rejected = false;
		try { parseEndpoint(`https://solscribe${char}.example.invalid`); } catch { rejected = true; }
		if (!rejected) fail(`a server address with character ${char.charCodeAt(0)} must be rejected`);
	}
	if (parseEndpoint("https://bücher.example.invalid").origin !== "https://xn--bcher-kva.example.invalid") fail("an international server name must work");
	pass("server addresses with control or separator characters are rejected");
}

async function checkSecureConnections(): Promise<void> {
	const requests: RequestUrlParam[] = [];
	const plugin = new SolScribePlugin(new App(), { id: "solscribe" });
	const key = "synthetic-read-key";
	const origin = "http://solscribe.example.invalid:8443";
	const state = { syncedUpTo: "2026-12-29T18:00:00Z", pendingImportIds: ["synthetic-id"], lastSyncAt: "2026-12-29T19:00:00Z", lastDigestAutoPullDate: "2026-12-28" };
	const denied = async (): Promise<string> => {
		const before = requests.length;
		let message = "";
		try { await plugin.client.health(); } catch (error) { message = String(error); }
		if (!message || requests.length !== before) fail("blocked endpoint reached transport");
		return message;
	};
	setRequestUrlMock(async (param) => {
		requests.push(param);
		return { status: 200, text: '{"status":"ok","version":"synthetic"}' };
	});
	try {
		await plugin.saveConnection("solscribe.example.invalid:8443/proxy/", key);
		await plugin.client.health();
		if (requests[0]?.url !== "https://solscribe.example.invalid:8443/proxy/api/v1/health" ||
			requests[0]?.headers?.["X-API-Key"] !== key) fail("new scheme-less URL must default to authenticated HTTPS");
		if (parseEndpoint("[::1]:8443").url !== "https://[::1]:8443") fail("IPv6 server address must work");
		pass("new bare host, reverse proxy path and IPv6 default to HTTPS");

		await plugin.saveConnection(origin + "/proxy", key);
		if (!(await denied()).includes("Allow HTTP")) fail("explicit HTTP must request origin consent");
		await plugin.setHttpConsent(origin, true);
		await plugin.client.health();
		if (requests.at(-1)?.url !== origin + "/proxy/api/v1/health") fail("explicit consent must allow HTTP");
		await plugin.saveConnection(origin + "/other", key);
		if (plugin.settings.httpConsentOrigin !== origin) fail("same-origin path change must retain consent");
		await plugin.client.health();
		await plugin.saveConnection("http://solscribe.example.invalid:8444", key);
		await denied();
		if (plugin.settings.httpConsentOrigin) fail("changed port must clear consent");
		await plugin.saveConnection("http://other.example.invalid", key);
		await denied();
		if (parseEndpoint("http://SOLSCRIBE.EXAMPLE.INVALID:80").origin !== "http://solscribe.example.invalid") fail("normalize equivalent HTTP origins");
		pass("HTTP opt-in works only for the explicitly approved origin; changed host or port blocks");

		for (const [input, expectedUrl, consent, warning] of [
			[origin + "/proxy", origin + "/proxy", origin, false],
			["solscribe.example.invalid:8443/proxy", origin + "/proxy", "", false],
			["https://solscribe.example.invalid:8443", "https://solscribe.example.invalid:8443", "", true],
		] as const) {
			await plugin.saveData({ settings: { serverUrl: input, apiKey: key, allowSelfSignedCerts: true }, state });
			await plugin.loadPluginData();
			const saved = await plugin.loadData() as { settings: Record<string, unknown> };
			if ("allowSelfSignedCerts" in saved.settings || saved.settings.httpConsentOrigin !== consent ||
				plugin.settings.serverUrl !== expectedUrl || plugin.settings.apiKey !== key ||
				plugin.settings.tlsMigrationWarning !== warning || JSON.stringify(plugin.state) !== JSON.stringify({...plugin.state, ...state})) fail("legacy endpoint/consent/state migration incorrect");
			await plugin.loadPluginData();
			if (plugin.settings.httpConsentOrigin !== consent) fail("consent changed after reload");
			if (input.startsWith("http://")) await plugin.client.health();
			else if (!input.startsWith("https://")) await denied();
			else {
				await plugin.testSavedConnection();
				if (plugin.settings.tlsMigrationWarning) fail("verified HTTPS test must clear migration warning");
			}
		}
		pass("legacy explicit HTTP remains usable, bare HTTP pauses once, HTTPS bypass warning persists until verified");

		await plugin.saveData({ settings: { serverUrl: "solscribe.example.invalid:8443", apiKey: key, autoSyncEnabled: true, autoPullDigest: true, digestPullHour: 0 }, state });
		await plugin.loadPluginData();
		const beforeState = JSON.stringify(plugin.state);
		const beforeCalls = requests.length;
		await autoSync(plugin);
		await (plugin as unknown as { maybeAutoPullDigest(): Promise<void> }).maybeAutoPullDigest();
		try { await plugin.testSavedConnection(); } catch { /* expected: consent required */ }
		if (requests.length !== beforeCalls || JSON.stringify(plugin.state) !== beforeState) fail("blocked HTTP must not poll, test or mutate sync/digest state");
		await plugin.setHttpConsent(origin, true);
		await plugin.saveConnection("https://solscribe.example.invalid:8443", key);
		if (JSON.stringify(plugin.state) !== beforeState || plugin.settings.httpConsentOrigin) fail("same-endpoint scheme switch must preserve progress and clear HTTP consent");
		pass("blocked background jobs preserve sync/digest progress and a scheme-only migration retains progress");

		for (const invalid of [
			"ftp://solscribe.example.invalid", "http:/host", "https:host", "https://user:password@solscribe.example.invalid",
			"https://@solscribe.example.invalid", "https://solscribe.example.invalid?foo=bar",
			"https://solscribe.example.invalid#fragment", "//solscribe.example.invalid", "https://", "https://solscribe.example.invalid\\other",
		]) {
			const oldAddress = plugin.settings.serverUrl;
			let error = false;
			try { await plugin.saveConnection(invalid, key); } catch { error = true; }
			if (!error || plugin.settings.serverUrl !== oldAddress) fail("invalid draft must never save");
			plugin.settings.serverUrl = invalid;
			await denied();
			plugin.settings.serverUrl = oldAddress;
		}
		pass("malformed or credential-bearing addresses cannot save or reach transport");

		await plugin.saveConnection("https://solscribe.example.invalid:8443", key);
		for (const [failure, expected] of [
			["net::ERR_CERT_AUTHORITY_INVALID", "certificate verification failed"],
			["net::ERR_SSL_PROTOCOL_ERROR", "did not answer with HTTPS"],
			["getaddrinfo ENOTFOUND certs.lan", "ENOTFOUND"],
			["ECONNREFUSED", "ECONNREFUSED"],
		]) {
			let attempts = 0;
			setRequestUrlMock(async () => { attempts++; throw new Error(failure); });
			let message = "";
			try { await plugin.client.health(); } catch (error) { message = String(error); }
			if (attempts !== 1 || !message.includes(expected!) || message.includes(key)) fail("TLS/network errors must be actionable with no insecure fallback or leaked key");
		}
		pass("certificate, HTTP-only, DNS and refused-connection failures are distinct, without retry");
	} finally {
		setRequestUrlMock();
	}
}

async function checkConnectionChangeDuringImport(): Promise<void> {
	const app = new App();
	const plugin = syntheticPlugin(app);
	plugin.settings.noteContent = "both";
	const url = "http://synthetic.example.invalid";
	await plugin.saveConnection(url, "synthetic-key");
	await plugin.setHttpConsent(url, true);
	plugin.state.syncedUpTo = "2026-12-19T12:00:00Z";
	plugin.state.pendingImportIds = ["revocation"];
	const before = JSON.stringify(plugin.state);
	const item = syntheticTranscript("revocation");
	plugin.client.listRecentTranscriptions = async () => ({ transcriptions: [item], total: 1, page: 1, limit: 50, total_pages: 1 });
	let exports = 0;
	plugin.client.getReport = async () => {
		await plugin.setHttpConsent(url, false);
		return { id: "synthetic-report", transcription_id: item.id, summary: "Synthetic summary", key_points: [], decisions: [], follow_ups: [], llm_model: "test", generated_at: "2026-12-19T17:31:00Z" };
	};
	plugin.client.exportMarkdown = async () => { exports++; return "unexpected"; };
	await autoSync(plugin);
	if (exports !== 0 || app.vault.files.size !== 0 || JSON.stringify(plugin.state) !== before) fail("revoking consent mid-import must not send more requests, write a note or consume sync progress");
	pass("revoking HTTP consent mid-import stops the second request and leaves sync state intact");
}

async function main(): Promise<void> {
	checkAddressCharacters();
	await checkDailyNoteDigest();
	await checkSecureConnections();
	await checkConnectionChangeDuringImport();
	await checkImportNameCollisions();
	await checkSyncTimestampOffsets();
	await checkSyncRetries();
	await checkMarkedReimport();
	await checkLegacyReimport();
	await checkUnavailableSummary();
	await checkDamagedMarkers();
	await checkMarkerTextInBody();
	await checkSyncState();
	await checkSimultaneousImports();
	await checkSyncStart();
	await checkQuietLogs();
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
		settings: { serverUrl: parseEndpoint(serverUrl).url, httpConsentOrigin: parseEndpoint(serverUrl).insecure ? parseEndpoint(serverUrl).origin : "", apiKey, synthesizeReflection: false, noteContent },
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
