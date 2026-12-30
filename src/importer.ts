import { App, TFile, normalizePath } from "obsidian";
import type { SolScribeClient } from "./api";
import type { NoteContent } from "./settings";
import {
	REPORT_UNAVAILABLE,
	type TranscriptionSummary,
	type TranscriptReport,
} from "./types";
import {
	ensureFolder,
	findNoteBySourceId,
	sanitizeNoteName,
} from "./vault";

export interface ImportResult {
	file: TFile;
	created: boolean;
	/** True when summary content was requested but the server had none. */
	summaryUnavailable: boolean;
}

function yamlQuote(s: string): string {
	return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ")}"`;
}

function noteTitle(t: TranscriptionSummary): string {
	return t.title.trim() !== "" ? t.title : `Transcription ${t.id}`;
}

function reportHasContent(report: TranscriptReport): boolean {
	const summary = report.summary.trim();
	const hasSummary = summary !== "" && summary !== REPORT_UNAVAILABLE;
	return (
		hasSummary ||
		report.key_points.length > 0 ||
		report.decisions.length > 0 ||
		report.follow_ups.length > 0
	);
}

function renderSection(heading: string, items: string[]): string[] {
	if (items.length === 0) {
		return [];
	}
	return [
		`## ${heading}`,
		"",
		...items.map((item) => `- ${item.trim()}`),
		"",
	];
}

/** The transcript export's own frontmatter block, so it isn't duplicated. */
function stripExportFrontmatter(markdown: string): string {
	const match = /^---\n[\s\S]*?\n---\n+/.exec(markdown);
	return match !== null ? markdown.slice(match[0].length) : markdown;
}

const TRANSCRIPT_START = "%% solscribe-transcript:start %%";
const TRANSCRIPT_END = "%% solscribe-transcript:end %%";

/** Keep frontmatter outside the managed body, including for raw exports. */
function splitFrontmatter(content: string): { front: string; body: string } {
	const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content);
	const front = match?.[0] ?? "";
	return { front, body: content.slice(front.length) };
}

function markedBody(body: string): string {
	return `${TRANSCRIPT_START}\n${body}${body.endsWith("\n") ? "" : "\n"}${TRANSCRIPT_END}\n`;
}

/** Marker text inside an imported body would end the managed section early. */
function withoutMarkers(body: string): string {
	return [TRANSCRIPT_START, TRANSCRIPT_END].reduce(
		(text, marker) => text.split(marker).join(marker.replace(/%/g, "").trim()),
		body,
	);
}

/**
 * Replaces the managed section of an existing note, or appends one if the note
 * has none. The last start marker counts: if someone deleted an end marker, an
 * earlier start would pair with a later section and swallow the text between.
 */
function updateNote(current: string, body: string, keepExisting: boolean): string {
	const start = current.lastIndexOf(TRANSCRIPT_START);
	const inner = start + TRANSCRIPT_START.length;
	const end = current.indexOf(TRANSCRIPT_END, inner);
	if (start < splitFrontmatter(current).front.length || end === -1) {
		return current + (current.endsWith("\n") ? "\n" : "\n\n") + markedBody(body);
	}
	if (keepExisting && current.slice(inner, end).trim() !== "") {
		return current;
	}
	return current.slice(0, start) + markedBody(body).trimEnd() + current.slice(end + TRANSCRIPT_END.length);
}

/**
 * Renders a summary note: frontmatter (carrying source_id for idempotency and
 * digest linking) then the LLM report — summary, key points, decisions,
 * follow-ups. Empty sections are omitted. When the report has no content the
 * body says so rather than leaving a blank note.
 */
export function renderSummaryNote(
	transcription: TranscriptionSummary,
	report: TranscriptReport,
): string {
	const title = noteTitle(transcription);
	const front: string[] = [
		"---",
		`title: ${yamlQuote(title)}`,
		`date: ${transcription.created_at}`,
		`source_id: ${transcription.id}`,
		"type: solscribe-summary",
	];
	if (
		transcription.quality_flag !== undefined &&
		transcription.quality_flag !== ""
	) {
		front.push(`quality_flag: ${transcription.quality_flag}`);
	}
	if (report.llm_model !== "" && report.llm_model !== "none") {
		front.push(`llm_model: ${yamlQuote(report.llm_model)}`);
	}
	front.push("---", "");

	const body: string[] = [`# ${title}`, ""];
	if (reportHasContent(report)) {
		const summary = report.summary.trim();
		if (summary !== "" && summary !== REPORT_UNAVAILABLE) {
			body.push(summary, "");
		}
		body.push(...renderSection("Key points", report.key_points));
		body.push(...renderSection("Decisions", report.decisions));
		body.push(...renderSection("Follow-ups", report.follow_ups));
	} else {
		body.push(
			"> [!warning] Summary unavailable",
			"> The server could not produce an analysis for this transcript (often the case for silent or flagged captures).",
			"",
		);
	}

	return front.join("\n") + body.join("\n").replace(/\n+$/, "") + "\n";
}

/**
 * Imports transcripts as vault notes. Content follows the note-content setting:
 * the LLM summary (default), the raw transcript export, or both. Idempotent —
 * notes are keyed on the source_id frontmatter, so re-importing (including
 * after switching content mode) updates the existing note in place instead of
 * duplicating it, even if the note was renamed or moved.
 */
export class TranscriptImporter {
	/** The last vault write. Each write waits for it, so two imports never race. */
	private lastWrite: Promise<unknown> = Promise.resolve();
	/** New notes by transcription ID, until Obsidian has indexed them. */
	private readonly unindexed = new Map<string, TFile>();

	constructor(
		private readonly app: App,
		private readonly client: SolScribeClient,
		private readonly transcriptFolder: () => string,
		private readonly noteContent: () => NoteContent,
	) {}

	private async buildContent(
		transcription: TranscriptionSummary,
		assertCurrent: () => void,
	): Promise<{ content: string; summaryUnavailable: boolean }> {
		assertCurrent();
		const mode = this.noteContent();

		if (mode === "transcript") {
			return {
				content: await this.client.exportMarkdown(transcription.id),
				summaryUnavailable: false,
			};
		}

		const report = await this.client.getReport(transcription.id);
		assertCurrent();
		const summaryUnavailable = !reportHasContent(report);
		const summaryNote = renderSummaryNote(transcription, report);

		if (mode === "summary") {
			return { content: summaryNote, summaryUnavailable };
		}

		// "both": summary note, then the transcript under its own heading.
		const transcript = stripExportFrontmatter(
			await this.client.exportMarkdown(transcription.id),
		).trim();
		const content = `${summaryNote.replace(/\n+$/, "")}\n\n## Transcript\n\n${transcript}\n`;
		return { content, summaryUnavailable };
	}

	async importTranscription(
		transcription: TranscriptionSummary,
		stillCurrent: () => boolean = () => true,
	): Promise<ImportResult> {
		const assertCurrent = (): void => {
			if (!stillCurrent()) throw new Error("SolScribe connection changed during import. Try again.");
		};
		const { content, summaryUnavailable } =
			await this.buildContent(transcription, assertCurrent);

		const write = this.lastWrite.then(() => {
			assertCurrent();
			return this.writeNote(transcription, content, summaryUnavailable);
		});
		this.lastWrite = write.catch(() => undefined);
		return write;
	}

	private findNote(id: string): TFile | null {
		const indexed = findNoteBySourceId(this.app, id);
		const created = this.unindexed.get(id);
		if (indexed !== null || created === undefined) {
			this.unindexed.delete(id);
			return indexed;
		}
		const file = this.app.vault.getAbstractFileByPath(created.path);
		if (file === created && this.app.metadataCache.getFileCache(created) === null) {
			return created;
		}
		this.unindexed.delete(id);
		return null;
	}

	private async writeNote(
		transcription: TranscriptionSummary,
		content: string,
		summaryUnavailable: boolean,
	): Promise<ImportResult> {
		const { front, body: rawBody } = splitFrontmatter(content);
		const body = withoutMarkers(rawBody);
		const existing = this.findNote(transcription.id);
		if (existing !== null) {
			await this.app.vault.process(existing, (current) =>
				updateNote(current, body, summaryUnavailable),
			);
			return { file: existing, created: false, summaryUnavailable };
		}

		const folder = normalizePath(this.transcriptFolder().trim()).replace(/\/+$/, "");
		await ensureFolder(this.app, folder);

		const datePrefix = transcription.created_at.slice(0, 10);
		const base = sanitizeNoteName(`${datePrefix} ${noteTitle(transcription)}`);
		const dir = folder === "" ? "" : `${folder}/`;
		const shortId = sanitizeNoteName(transcription.id.slice(0, 8)) || "transcript";
		let path = `${dir}${base}.md`;

		for (let collision = 1; this.app.vault.getAbstractFileByPath(path) !== null; collision++) {
			const suffix = collision === 1 ? ` ${shortId}` : ` ${shortId} ${collision}`;
			path = `${dir}${base.slice(0, 120 - suffix.length).trimEnd()}${suffix}.md`;
		}

		const file = await this.app.vault.create(path, front + markedBody(body));
		this.unindexed.set(transcription.id, file);
		return { file, created: true, summaryUnavailable };
	}
}
