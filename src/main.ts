import { Notice, Plugin } from "obsidian";
import { parseEndpoint, SolScribeClient } from "./api";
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
		httpConsentOrigin: this.settings.httpConsentOrigin,
	}));
	private importer: TranscriptImporter = new TranscriptImporter(
		this.app,
		this.client,
		() => this.settings.transcriptFolder,
		() => this.settings.noteContent,
	);
	private autoSyncRunning = false;
	private connectionRevision = 0;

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
		const legacy = (data.settings ?? {}) as Partial<SolScribeSettings> & { allowSelfSignedCerts?: boolean };
		const { allowSelfSignedCerts, ...settings } = legacy;
		this.settings = { ...DEFAULT_SETTINGS, ...settings };
		this.state = { ...DEFAULT_STATE, ...data.state };
		// The old scheme-less default was HTTP. Preserve that endpoint, never
		// silently upgrade or downgrade it, and require consent for implicit HTTP.
		let migrated = "allowSelfSignedCerts" in legacy;
		if (this.settings.serverUrl && !("httpConsentOrigin" in legacy)) {
			try {
				const explicitHttp = /^http:\/\//i.test(this.settings.serverUrl.trim());
				const endpoint = parseEndpoint(this.settings.serverUrl, "http");
				this.settings.serverUrl = endpoint.url;
				this.settings.httpConsentOrigin = endpoint.insecure && explicitHttp ? endpoint.origin : "";
				if (!endpoint.insecure && allowSelfSignedCerts === true) this.settings.tlsMigrationWarning = true;
				migrated = true;
			} catch {
				// Preserve an invalid legacy address so the user can correct it.
				migrated = true;
			}
		}
		if (migrated) {
			await this.savePluginData();
			if (this.settings.tlsMigrationWarning) new Notice("SolScribe: the former self-signed certificate bypass was removed. Configure trusted HTTPS and use Test connection.", 10000);
			else if (/^http:\/\//i.test(this.settings.serverUrl) && !this.settings.httpConsentOrigin) new Notice("SolScribe: your existing HTTP address was preserved. Auto-import pauses until you allow HTTP for this server in settings.", 10000);
		}
	}

	/** Save only deliberate edits, not partially typed URLs or API keys. */
	async saveConnection(serverUrl: string, apiKey: string): Promise<void> {
		const next = serverUrl.trim() ? parseEndpoint(serverUrl) : undefined;
		let previous;
		try { previous = parseEndpoint(this.settings.serverUrl); } catch { /* unset or malformed */ }
		const changed = (next?.url ?? "") !== (previous?.url ?? this.settings.serverUrl);
		const keyChanged = apiKey.trim() !== this.settings.apiKey;
		if (!changed && !keyChanged) return;
		this.connectionRevision++;
		this.settings.serverUrl = next?.url ?? "";
		this.settings.apiKey = apiKey.trim();
		if (previous?.origin !== next?.origin) this.settings.httpConsentOrigin = "";
		// Preserve progress across an HTTP-to-HTTPS scheme-only change.
		// A different host, port, or base path may be a different server.
		if (changed && previous && next) {
			const oldUrl = new URL(previous.url);
			const newUrl = new URL(next.url);
			if (oldUrl.hostname !== newUrl.hostname || oldUrl.port !== newUrl.port || oldUrl.pathname !== newUrl.pathname) this.resetSync();
		} else if (changed) {
			this.resetSync();
		}
		await this.savePluginData();
	}

	async setHttpConsent(origin: string, accepted: boolean): Promise<void> {
		const endpoint = parseEndpoint(this.settings.serverUrl);
		if (!endpoint.insecure || endpoint.origin !== origin) throw new Error("The server address changed. Review the HTTP setting again.");
		this.connectionRevision++;
		this.settings.httpConsentOrigin = accepted ? origin : "";
		await this.savePluginData();
	}

	async testSavedConnection(): Promise<string> {
		const revision = this.connectionRevision;
		const version = await this.client.testConnection();
		if (revision !== this.connectionRevision) throw new Error("Connection settings changed during the test. Save and test again.");
		if (!parseEndpoint(this.settings.serverUrl).insecure && this.settings.tlsMigrationWarning) {
			this.settings.tlsMigrationWarning = false;
			await this.savePluginData();
		}
		return version;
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
		const revision = this.connectionRevision;
		const current = () => revision === this.connectionRevision && this.client.isConnectionReady();
		let completed;
		try {
			const list = await this.client.listRecentTranscriptions(50);
			if (!current()) throw new Error("Connection settings changed. Choose a transcript again.");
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
					const result = await this.importer.importTranscription(item, current);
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

	private async pullDigest(day: Date, interactive = true): Promise<void> {
		const revision = this.connectionRevision;
		const date = localDateString(day);
		try {
			const digest = await this.client.getDigest(
				date,
				this.settings.synthesizeReflection,
				this.settings.minScore,
			);
			if (revision !== this.connectionRevision || !this.client.isConnectionReady()) {
				if (interactive) new Notice("SolScribe connection changed during the digest pull. Try again.");
				return;
			}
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
		if (!this.client.isConnectionReady()) {
			return;
		}
		await this.maybeAutoPullDigest();
		await this.maybeAutoSync();
	}

	private async maybeAutoPullDigest(): Promise<void> {
		if (!this.settings.autoPullDigest || !this.client.isConnectionReady()) {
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
		const state = this.state;
		const previousDate = state.lastDigestAutoPullDate;
		const revision = this.connectionRevision;
		state.lastDigestAutoPullDate = target;
		await this.savePluginData();
		if (revision === this.connectionRevision && this.client.isConnectionReady()) await this.pullDigest(yesterday, false);
		// Do not consume today's attempt if HTTP consent or the connection changed.
		if (revision !== this.connectionRevision && this.state === state && state.lastDigestAutoPullDate === target) {
			state.lastDigestAutoPullDate = previousDate;
			await this.savePluginData();
		}
	}

	private async maybeAutoSync(): Promise<void> {
		if (!this.settings.autoSyncEnabled || this.autoSyncRunning || !this.client.isConnectionReady()) {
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
		const revision = this.connectionRevision;
		const current = () => this.state === state && this.connectionRevision === revision && this.client.isConnectionReady();
		const watermark = Date.parse(state.syncedUpTo || state.lastSyncAt);
		const pending = new Set(state.pendingImportIds);
		const startedAt = new Date().toISOString();
		const list = await this.client.listRecentTranscriptions(50);
		if (!current()) return;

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
			if (!current()) return;
			try {
				await this.importer.importTranscription(transcription, current);
				pending.delete(transcription.id);
				imported++;
			} catch {
				// Errors can carry a note path, and so a transcript title. Keep them out of the log.
				pending.add(transcription.id);
				failed++;
			}
		}
		if (!current()) return;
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
