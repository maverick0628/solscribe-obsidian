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
import type { TranscriptionSummary } from "./types";
import { localDateString } from "./vault";

interface SyncState {
	/** Local time of the last sync. Spaces out polls. Empty: start from now. */
	lastSyncAt: string;
	/** Newest server update time already synced: later completions get auto-imported.
	 *  Data from before 0.2.1 lacks it, so its first sync uses lastSyncAt instead. */
	syncedUpTo: string;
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
	syncedUpTo: "",
	pendingImportIds: [],
	lastDigestAutoPullDate: "",
};

/** Newest server update time among these transcriptions, or "" when there is none. */
function newestUpdate(transcriptions: TranscriptionSummary[]): string {
	const times = transcriptions
		.map((t) => Date.parse(t.updated_at))
		.filter((time) => !Number.isNaN(time));
	return times.length > 0 ? new Date(Math.max(...times)).toISOString() : "";
}

export default class SolScribePlugin extends Plugin {
	override settings: SolScribeSettings = { ...DEFAULT_SETTINGS };
	state: SyncState = { ...DEFAULT_STATE };
	client: SolScribeClient = new SolScribeClient(() => ({
		serverUrl: this.settings.serverUrl,
		apiKey: this.settings.apiKey,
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
		// 0.2.1 used a desktop TLS bypass. Drop it even if it was enabled;
		// the native transport now always verifies the server certificate.
		const { allowSelfSignedCerts, ...settings } = (data.settings ?? {}) as Partial<SolScribeSettings> & { allowSelfSignedCerts?: boolean };
		this.settings = { ...DEFAULT_SETTINGS, ...settings };
		if (allowSelfSignedCerts === true) {
			new Notice("SolScribe: the old self-signed certificate bypass has been removed. Configure a trusted HTTPS certificate, then test the connection in settings.", 10000);
		}
		this.state = { ...DEFAULT_STATE, ...data.state };
	}

	async savePluginData(): Promise<void> {
		const data: PluginData = { settings: this.settings, state: this.state };
		await this.saveData(data);
	}

	/**
	 * Makes auto-sync start from now. The next sync only notes the server's newest
	 * update time, so nothing already on the server is imported. The state object is
	 * replaced so that a sync still running cannot write its progress into it.
	 */
	resetSync(): void {
		this.state = {
			...DEFAULT_STATE,
			lastDigestAutoPullDate: this.state.lastDigestAutoPullDate,
		};
	}

	private notifyError(context: string, err: unknown): void {
		const message = err instanceof Error ? err.message : String(err);
		new Notice(`SolScribe: ${context}: ${message}`, 8000);
		// The message can carry a note path, and so a transcript title. Keep it out of the log.
		console.error(`SolScribe: ${context}`);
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
		const elapsed = Date.now() - Date.parse(this.state.lastSyncAt);
		// A negative value means the local clock was set back, so sync now.
		if (elapsed >= 0 && elapsed < intervalMs) {
			return;
		}
		this.autoSyncRunning = true;
		try {
			await this.syncNewTranscriptions();
		} catch {
			console.error("SolScribe: auto-sync failed");
		} finally {
			this.autoSyncRunning = false;
		}
	}

	private async syncNewTranscriptions(): Promise<void> {
		// Compare server times with a server time: the local clock can be wrong.
		// With no starting point the comparison is always false, and nothing is new.
		const state = this.state;
		const watermark = Date.parse(state.syncedUpTo || state.lastSyncAt);
		const pending = new Set(state.pendingImportIds);
		const startedAt = new Date().toISOString();
		const list = await this.client.listRecentTranscriptions(50);

		const fresh = list.transcriptions.filter((t) => {
			if (t.status !== "completed") {
				return false;
			}
			if (!pending.has(t.id) && !(Date.parse(t.updated_at) > watermark)) {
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

		state.pendingImportIds = [...pending];
		state.lastSyncAt = startedAt;
		// Unfinished transcriptions count only when there is nothing better to start
		// from. On an empty server everything to come is new.
		state.syncedUpTo =
			newestUpdate(list.transcriptions.filter((t) => t.status === "completed")) ||
			state.syncedUpTo ||
			newestUpdate(list.transcriptions) ||
			(list.total === 0 ? new Date(0).toISOString() : "");
		await this.savePluginData();
		if (imported > 0) {
			new Notice(
				`SolScribe: auto-synced ${imported} transcription${imported === 1 ? "" : "s"}.`,
			);
		}
	}
}
