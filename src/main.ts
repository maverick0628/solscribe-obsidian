import { Notice, Plugin } from "obsidian";
import { SolScribeClient } from "./api";
import { writeDigestNote } from "./digest";
import { TranscriptImporter } from "./importer";
import { TranscriptionSuggestModal } from "./modal";
import {
	DEFAULT_SETTINGS,
	SolScribeSettingTab,
	type SolScribeSettings,
} from "./settings";
import { localDateString } from "./vault";

interface SyncState {
	/** ISO watermark: transcriptions updated after this get auto-imported. */
	lastSyncAt: string;
	/** Failed imports to retry while they remain in the newest-50 response. */
	pendingImportIds: string[];
	/** YYYY-MM-DD of the last digest auto-pull, to fire at most once a day. */
	lastDigestAutoPullDate: string;
}

interface PluginData {
	settings: SolScribeSettings;
	state: SyncState;
}

const DEFAULT_STATE: SyncState = {
	lastSyncAt: "",
	pendingImportIds: [],
	lastDigestAutoPullDate: "",
};

export default class SolScribePlugin extends Plugin {
	override settings: SolScribeSettings = { ...DEFAULT_SETTINGS };
	state: SyncState = { ...DEFAULT_STATE };
	client: SolScribeClient = new SolScribeClient(() => ({
		serverUrl: this.settings.serverUrl,
		apiKey: this.settings.apiKey,
		allowSelfSignedCerts: this.settings.allowSelfSignedCerts,
	}));
	private importer: TranscriptImporter = new TranscriptImporter(
		this.app,
		this.client,
		() => this.settings.transcriptFolder,
		() => this.settings.noteContent,
	);
	private autoSyncRunning = false;

	override async onload(): Promise<void> {
		await this.loadPluginData();

		this.addSettingTab(new SolScribeSettingTab(this.app, this));

		this.addCommand({
			id: "import-transcript",
			name: "Import transcript…",
			callback: () => void this.pickAndImportTranscript(),
		});

		this.addCommand({
			id: "pull-daily-digest",
			name: "Pull daily digest (today)",
			callback: () => void this.pullDigest(new Date()),
		});

		this.addCommand({
			id: "pull-yesterday-digest",
			name: "Pull daily digest (yesterday)",
			callback: () => {
				const yesterday = new Date();
				yesterday.setDate(yesterday.getDate() - 1);
				void this.pullDigest(yesterday);
			},
		});

		// One background ticker drives both the auto-sync poll and the daily
		// digest auto-pull; each gates itself on its own schedule.
		this.registerInterval(
			window.setInterval(() => void this.backgroundTick(), 60 * 1000),
		);
		this.app.workspace.onLayoutReady(() => void this.backgroundTick());
	}

	async loadPluginData(): Promise<void> {
		const raw: unknown = await this.loadData();
		const data = (raw ?? {}) as Partial<PluginData>;
		this.settings = { ...DEFAULT_SETTINGS, ...data.settings };
		this.state = { ...DEFAULT_STATE, ...data.state };
	}

	async savePluginData(): Promise<void> {
		const data: PluginData = { settings: this.settings, state: this.state };
		await this.saveData(data);
	}

	/**
	 * Sets the auto-sync watermark to now, so freshly enabled auto-sync picks
	 * up transcriptions from this point forward instead of backfilling the
	 * entire history.
	 */
	primeSyncWatermark(): void {
		if (this.state.lastSyncAt === "") {
			this.state.lastSyncAt = new Date().toISOString();
		}
	}

	private notifyError(context: string, err: unknown): void {
		const message = err instanceof Error ? err.message : String(err);
		new Notice(`SolScribe: ${context}: ${message}`, 8000);
		console.error(`SolScribe: ${context}`, err);
	}

	private async pickAndImportTranscript(): Promise<void> {
		let completed;
		try {
			const list = await this.client.listRecentTranscriptions(50);
			completed = list.transcriptions.filter((t) => t.status === "completed");
		} catch (err) {
			this.notifyError("failed to list transcriptions", err);
			return;
		}
		if (completed.length === 0) {
			new Notice("SolScribe: no completed transcriptions found.");
			return;
		}
		new TranscriptionSuggestModal(this.app, completed, (item) => {
			void (async () => {
				try {
					const result = await this.importer.importTranscription(item);
					new Notice(
						`SolScribe: ${result.created ? "imported" : "updated"} "${result.file.basename}"`,
					);
					if (result.summaryUnavailable) {
						new Notice(
							"SolScribe: no summary was available for this transcript.",
							6000,
						);
					}
					await this.app.workspace.getLeaf(false).openFile(result.file);
				} catch (err) {
					this.notifyError("import failed", err);
				}
			})();
		}).open();
	}

	private async pullDigest(day: Date): Promise<void> {
		const date = localDateString(day);
		try {
			const digest = await this.client.getDigest(
				date,
				this.settings.synthesizeReflection,
				this.settings.minScore,
			);
			if (digest.transcription_count === 0) {
				new Notice(`SolScribe: no transcriptions on ${date}.`);
				return;
			}
			const { file, mode } = await writeDigestNote(this.app, digest, {
				digestFolder: this.settings.digestFolder,
				categoryFilter: this.settings.categoryFilter,
				appendToDailyNote: this.settings.appendDigestToDailyNote,
			});
			new Notice(
				mode === "daily-note"
					? `SolScribe: digest written into daily note "${file.basename}"`
					: `SolScribe: digest saved to "${file.basename}"`,
			);
		} catch (err) {
			this.notifyError(`digest pull for ${date} failed`, err);
		}
	}

	private async backgroundTick(): Promise<void> {
		if (this.settings.serverUrl === "" || this.settings.apiKey === "") {
			return;
		}
		await this.maybeAutoPullDigest();
		await this.maybeAutoSync();
	}

	private async maybeAutoPullDigest(): Promise<void> {
		if (!this.settings.autoPullDigest) {
			return;
		}
		const now = new Date();
		if (now.getHours() < this.settings.digestPullHour) {
			return;
		}
		const yesterday = new Date(now);
		yesterday.setDate(yesterday.getDate() - 1);
		const target = localDateString(yesterday);
		if (this.state.lastDigestAutoPullDate === target) {
			return;
		}
		// Mark before pulling so a failing server doesn't retry every minute;
		// the manual commands remain available for recovery.
		this.state.lastDigestAutoPullDate = target;
		await this.savePluginData();
		await this.pullDigest(yesterday);
	}

	private async maybeAutoSync(): Promise<void> {
		if (!this.settings.autoSyncEnabled || this.autoSyncRunning) {
			return;
		}
		const intervalMs = this.settings.autoSyncIntervalMinutes * 60 * 1000;
		const last = Date.parse(this.state.lastSyncAt);
		if (!Number.isNaN(last) && Date.now() - last < intervalMs) {
			return;
		}
		this.autoSyncRunning = true;
		try {
			await this.syncNewTranscriptions();
		} catch (err) {
			console.error("SolScribe: auto-sync failed", err);
		} finally {
			this.autoSyncRunning = false;
		}
	}

	private async syncNewTranscriptions(): Promise<void> {
		const watermark = Date.parse(this.state.lastSyncAt);
		const pending = new Set(this.state.pendingImportIds);
		const startedAt = new Date().toISOString();
		const list = await this.client.listRecentTranscriptions(50);

		const fresh = list.transcriptions.filter((t) => {
			if (t.status !== "completed") {
				return false;
			}
			if (
				!pending.has(t.id) &&
				!Number.isNaN(watermark) &&
				!(Date.parse(t.updated_at) > watermark)
			) {
				return false;
			}
			if (
				this.settings.autoSyncSkipFlagged &&
				t.quality_flag !== undefined &&
				t.quality_flag !== ""
			) {
				return false;
			}
			return true;
		});

		const listedIds = new Set(list.transcriptions.map((t) => t.id));
		for (const id of pending) {
			if (!listedIds.has(id)) pending.delete(id);
		}

		let imported = 0;
		let failed = 0;
		for (const transcription of fresh) {
			try {
				await this.importer.importTranscription(transcription);
				pending.delete(transcription.id);
				imported++;
			} catch {
				// Errors can carry a note path, and so a transcript title. Keep them out of the log.
				pending.add(transcription.id);
				failed++;
			}
		}
		if (failed > 0) {
			console.error(`SolScribe: ${failed} auto-sync import(s) failed and will be retried`);
		}

		this.state.pendingImportIds = [...pending];
		this.state.lastSyncAt = startedAt;
		await this.savePluginData();
		if (imported > 0) {
			new Notice(
				`SolScribe: auto-synced ${imported} transcription${imported === 1 ? "" : "s"}.`,
			);
		}
	}
}
