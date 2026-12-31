import { App, TFile, moment, normalizePath } from "obsidian";
import type { Digest, DigestItem } from "./types";
import { parseCategoryFilter } from "./settings";
import {
	ensureFolder,
	findNoteBySourceId,
	formatDuration,
	upsertNote,
} from "./vault";

const SECTION_START = "%% solscribe-digest:start %%";
const SECTION_END = "%% solscribe-digest:end %%";

/** Digest items surviving the plugin-side category filter. */
export function filterDigestItems(
	items: DigestItem[],
	categoryFilter: string,
): DigestItem[] {
	const categories = parseCategoryFilter(categoryFilter);
	if (categories.length === 0) {
		return items;
	}
	return items.filter(
		(item) =>
			item.category !== undefined &&
			categories.includes(item.category.toLowerCase()),
	);
}

function renderItem(app: App, item: DigestItem): string {
	const note = findNoteBySourceId(app, item.id);
	const label = note !== null ? `[[${note.basename}]]` : item.title;

	const meta: string[] = [];
	if (item.category !== undefined && item.category !== "") {
		meta.push(item.category);
	}
	if (item.score !== undefined && item.score > 0) {
		meta.push(`score ${item.score}`);
	}
	meta.push(formatDuration(item.duration_seconds));

	const flagged = item.quality_flag !== undefined && item.quality_flag !== "";
	const badge = flagged ? "⚠️ " : "";
	const flagNote = flagged ? ` — flagged: ${item.quality_flag}` : "";

	let line = `- ${badge}${label} (${meta.join(", ")})${flagNote}`;
	if (item.summary !== undefined && item.summary.trim() !== "") {
		line += `\n\t- ${item.summary.trim().replace(/\s*\n\s*/g, " ")}`;
	}
	return line;
}

/** The digest body (no frontmatter) — reflection first, then the items. */
export function renderDigestBody(
	app: App,
	digest: Digest,
	categoryFilter: string,
): string {
	const lines: string[] = [];
	if (digest.reflection !== undefined && digest.reflection.trim() !== "") {
		lines.push(digest.reflection.trim(), "");
	}
	const items = filterDigestItems(digest.items, categoryFilter);
	if (items.length === 0) {
		lines.push("*No transcriptions matched the digest filters.*");
	} else {
		lines.push("### Transcripts", "");
		for (const item of items) {
			lines.push(renderItem(app, item));
		}
	}
	return lines.join("\n");
}

function renderStandaloneNote(
	app: App,
	digest: Digest,
	categoryFilter: string,
): string {
	const frontmatter = [
		"---",
		`date: ${digest.date}`,
		"type: solscribe-digest",
		`transcription_count: ${digest.transcription_count}`,
		`total_duration: "${formatDuration(digest.total_duration_seconds)}"`,
	];
	if (digest.categories !== undefined && digest.categories.length > 0) {
		frontmatter.push("categories:");
		for (const category of digest.categories) {
			frontmatter.push(`  - ${JSON.stringify(category)}`);
		}
	}
	frontmatter.push("---", "");

	return [
		...frontmatter,
		`# SolScribe Digest — ${digest.date}`,
		"",
		renderDigestBody(app, digest, categoryFilter),
		"",
	].join("\n");
}

interface DailyNotesOptions {
	folder: string;
	format: string;
}

/**
 * Reads the core Daily Notes plugin's folder/format settings. The internal
 * plugin registry isn't part of the public typings, so the access path is
 * narrowed step by step from unknown.
 */
function getDailyNotesOptions(app: App): DailyNotesOptions {
	const holder = app as unknown as {
		internalPlugins?: {
			getPluginById?: (id: string) =>
				| { instance?: { options?: { folder?: string; format?: string } } }
				| null
				| undefined;
		};
	};
	const options = holder.internalPlugins?.getPluginById?.("daily-notes")
		?.instance?.options;
	return {
		folder: options?.folder ?? "",
		format: options?.format ?? "",
	};
}

function findDailyNote(app: App, digestDate: string): TFile | null {
	const options = getDailyNotesOptions(app);
	const format = options.format !== "" ? options.format : "YYYY-MM-DD";
	// obsidian's typings expose moment as a namespace without call signatures
	// (an esModuleInterop artifact); at runtime it is the callable moment fn.
	const momentFn = moment as unknown as (
		input: string,
		parseFormat: string,
	) => { format: (fmt: string) => string };
	// digestDate is YYYY-MM-DD; parse as local time.
	const name = momentFn(digestDate, "YYYY-MM-DD").format(format);
	const folder = options.folder.trim().replace(/\/+$/, "");
	const path = normalizePath(folder === "" ? `${name}.md` : `${folder}/${name}.md`);
	const file = app.vault.getAbstractFileByPath(path);
	return file instanceof TFile ? file : null;
}

/**
 * Writes the digest into the vault and returns the target note.
 *
 * Standalone mode upserts one note per day in the digest folder. Daily-note
 * mode replaces a marker-delimited section inside that day's daily note so
 * repeated pulls stay idempotent; it falls back to standalone mode when the
 * daily note doesn't exist.
 */
export async function writeDigestNote(
	app: App,
	digest: Digest,
	options: {
		digestFolder: string;
		categoryFilter: string;
		appendToDailyNote: boolean;
	},
): Promise<{ file: TFile; mode: "standalone" | "daily-note" }> {
	if (options.appendToDailyNote) {
		const daily = findDailyNote(app, digest.date);
		if (daily !== null) {
			const body = renderDigestBody(app, digest, options.categoryFilter);
			const section = `${SECTION_START}\n## SolScribe Digest\n\n${body}\n${SECTION_END}`;
			// Atomic: text typed or synced into the note meanwhile is never lost.
			await app.vault.process(daily, (content) => {
				const start = content.indexOf(SECTION_START);
				const end = content.indexOf(SECTION_END);
				return start !== -1 && end !== -1 && end > start
					? content.slice(0, start) +
							section +
							content.slice(end + SECTION_END.length)
					: `${content.replace(/\n+$/, "")}\n\n${section}\n`;
			});
			return { file: daily, mode: "daily-note" };
		}
	}

	const folder = options.digestFolder.trim().replace(/\/+$/, "");
	await ensureFolder(app, folder);
	const dir = folder === "" ? "" : `${folder}/`;
	const path = `${dir}${digest.date} Digest.md`;
	const { file } = await upsertNote(
		app,
		path,
		renderStandaloneNote(app, digest, options.categoryFilter),
	);
	return { file, mode: "standalone" };
}
