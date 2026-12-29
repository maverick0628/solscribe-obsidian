import { App, FuzzySuggestModal } from "obsidian";
import type { TranscriptionSummary } from "./types";
import { formatDuration } from "./vault";

export class TranscriptionSuggestModal extends FuzzySuggestModal<TranscriptionSummary> {
	constructor(
		app: App,
		private readonly items: TranscriptionSummary[],
		private readonly onPick: (item: TranscriptionSummary) => void,
	) {
		super(app);
		this.setPlaceholder("Select a transcription to import…");
	}

	getItems(): TranscriptionSummary[] {
		return this.items;
	}

	getItemText(item: TranscriptionSummary): string {
		const title =
			item.title.trim() !== "" ? item.title : `Transcription ${item.id}`;
		const date = item.created_at.slice(0, 10);
		const flag =
			item.quality_flag !== undefined && item.quality_flag !== ""
				? ` ⚠️ ${item.quality_flag}`
				: "";
		return `${title} — ${date} (${formatDuration(item.duration_seconds)})${flag}`;
	}

	onChooseItem(item: TranscriptionSummary): void {
		this.onPick(item);
	}
}
