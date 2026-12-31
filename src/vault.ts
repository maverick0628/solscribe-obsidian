import { App, TFile, TFolder, normalizePath } from "obsidian";

/**
 * Vault helpers. Everything goes through the official Vault API — never the
 * filesystem — so LiveSync (CouchDB) sees every write.
 */

/** Strips characters Obsidian forbids or that break wikilinks. */
export function sanitizeNoteName(name: string): string {
	return name
		.replace(/[\\/:*?"<>|#^[\]]/g, "-")
		.replace(/\s+/g, " ")
		.replace(/-{2,}/g, "-")
		.trim()
		.replace(/^\.+/, "")
		.slice(0, 120);
}

/** Creates the folder (and any missing parents) if it doesn't exist. */
export async function ensureFolder(app: App, path: string): Promise<void> {
	const normalized = normalizePath(path);
	if (normalized === "" || normalized === "/") {
		return;
	}
	const segments = normalized.split("/");
	let current = "";
	for (const segment of segments) {
		current = current === "" ? segment : `${current}/${segment}`;
		const existing = app.vault.getAbstractFileByPath(current);
		if (existing instanceof TFolder) {
			continue;
		}
		if (existing !== null) {
			throw new Error(`"${current}" exists but is not a folder.`);
		}
		await app.vault.createFolder(current);
	}
}

/** Finds the note whose frontmatter source_id matches the transcription id. */
export function findNoteBySourceId(app: App, sourceId: string): TFile | null {
	for (const file of app.vault.getMarkdownFiles()) {
		const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
		if (frontmatter !== undefined && frontmatter["source_id"] === sourceId) {
			return file;
		}
	}
	return null;
}

/** Writes content to path, creating or replacing as needed. */
export async function upsertNote(
	app: App,
	path: string,
	content: string,
): Promise<{ file: TFile; created: boolean }> {
	const normalized = normalizePath(path);
	const existing = app.vault.getAbstractFileByPath(normalized);
	if (existing instanceof TFile) {
		await app.vault.process(existing, () => content);
		return { file: existing, created: false };
	}
	if (existing !== null) {
		throw new Error(`"${normalized}" exists but is not a file.`);
	}
	const file = await app.vault.create(normalized, content);
	return { file, created: true };
}

export function formatDuration(totalSeconds: number): string {
	const seconds = Math.max(0, Math.round(totalSeconds));
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

/** YYYY-MM-DD in local time. */
export function localDateString(date: Date): string {
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
