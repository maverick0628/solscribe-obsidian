import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type SolScribePlugin from "./main";
import { parseEndpoint } from "./api";

export type NoteContent = "summary" | "transcript" | "both";

export interface SolScribeSettings {
	serverUrl: string;
	apiKey: string;
	/** Consent is specific to a normalized HTTP scheme, hostname and port. */
	httpConsentOrigin: string;
	tlsMigrationWarning: boolean;
	/** Vault folder for imported transcript notes. */
	transcriptFolder: string;
	/**
	 * What an imported note contains:
	 *  - "summary": the LLM report (summary, key points, decisions, follow-ups)
	 *  - "transcript": the raw speaker-attributed transcript
	 *  - "both": summary first, then the transcript
	 */
	noteContent: NoteContent;
	/** Vault folder for daily digest notes. */
	digestFolder: string;
	/** Append the digest to the daily note instead of a standalone note. */
	appendDigestToDailyNote: boolean;
	/** Digest: include only items scoring >= N (0 = all). */
	minScore: number;
	/** Digest: comma-separated categories to keep (empty = all). */
	categoryFilter: string;
	/** Digest: request the LLM reflection narrative. */
	synthesizeReflection: boolean;
	/** Pull yesterday's digest automatically once per day. */
	autoPullDigest: boolean;
	/** Local hour (0-23) after which the auto-pull fires. */
	digestPullHour: number;
	/** Poll for new completed transcriptions and import them. */
	autoSyncEnabled: boolean;
	autoSyncIntervalMinutes: number;
	/** Skip quality-flagged transcriptions during auto-sync. */
	autoSyncSkipFlagged: boolean;
}

export const DEFAULT_SETTINGS: SolScribeSettings = {
	serverUrl: "",
	apiKey: "",
	httpConsentOrigin: "",
	tlsMigrationWarning: false,
	transcriptFolder: "SolScribe/Transcripts",
	noteContent: "summary",
	digestFolder: "SolScribe/Digests",
	appendDigestToDailyNote: false,
	minScore: 0,
	categoryFilter: "",
	synthesizeReflection: true,
	autoPullDigest: false,
	digestPullHour: 7,
	autoSyncEnabled: false,
	autoSyncIntervalMinutes: 30,
	autoSyncSkipFlagged: false,
};

/** Categories from the filter setting, lowercased; empty array = no filter. */
export function parseCategoryFilter(filter: string): string[] {
	return filter
		.split(",")
		.map((c) => c.trim().toLowerCase())
		.filter((c) => c !== "");
}

export class SolScribeSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: SolScribePlugin,
	) {
		super(app, plugin);
	}

	override display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl).setName("Connection").setHeading();

		let draftUrl = this.plugin.settings.serverUrl;
		let draftKey = this.plugin.settings.apiKey;
		new Setting(containerEl)
			.setName("Server URL")
			.setDesc("HTTPS is the default. For a self-hosted HTTP server enter http:// explicitly, save, and allow HTTP for that server.")
			.addText((text) => text.setPlaceholder("https://your-server:8443").setValue(draftUrl).onChange((value) => { draftUrl = value; }));

		new Setting(containerEl)
			.setName("API key")
			.setDesc("Read-scope SolScribe API key (Settings → API Keys in the web app).")
			.addText((text) => {
				text.inputEl.type = "password";
				text.setPlaceholder("hxs_…").setValue(draftKey).onChange((value) => { draftKey = value; });
			});

		new Setting(containerEl)
			.setName("Save connection")
			.setDesc("Only saved settings are used for tests and background imports. Check the address before saving: your key will be sent to that server.")
			.addButton((btn) => btn.setButtonText("Save").onClick(async () => {
				btn.setDisabled(true);
				try {
					await this.plugin.saveConnection(draftUrl, draftKey);
					this.display();
					new Notice("SolScribe connection settings saved.");
				} catch (error) {
					new Notice(error instanceof Error ? error.message : String(error));
					btn.setDisabled(false);
				}
			}));

		let endpoint;
		try { endpoint = parseEndpoint(this.plugin.settings.serverUrl); } catch { /* not yet configured */ }
		if (endpoint?.insecure) {
			const origin = endpoint.origin;
			new Setting(containerEl)
				.setName("Allow HTTP for " + origin)
				.setDesc("HTTP is not encrypted. Anyone on the network path can read your API key and transcripts or alter responses. On another network this address may reach a different device. Use only on a trusted LAN or VPN; HTTPS is recommended.")
				.addToggle((toggle) => toggle.setValue(this.plugin.settings.httpConsentOrigin === origin).onChange(async (accepted) => {
					try { await this.plugin.setHttpConsent(origin, accepted); }
					catch (error) { new Notice(error instanceof Error ? error.message : String(error)); this.display(); }
				}));
		}

		new Setting(containerEl)
			.setName("Certificate verification")
			.setDesc(this.plugin.settings.tlsMigrationWarning && !endpoint?.insecure
				? "The old certificate bypass was removed. Configure a certificate trusted by your device and matching the hostname, then use Test connection. This warning remains until a verified HTTPS test succeeds."
				: "HTTPS requires a certificate trusted by the device and matching the server hostname. Untrusted certificates are never bypassed, including the one a new SolScribe server makes for itself. The README lists the ways to connect.");

		new Setting(containerEl)
			.setName("Test connection")
			.setDesc("Verifies the server is reachable and the API key works.")
			.addButton((btn) =>
				btn.setButtonText("Test").onClick(async () => {
					btn.setDisabled(true);
					try {
						if (draftUrl !== this.plugin.settings.serverUrl || draftKey !== this.plugin.settings.apiKey) throw new Error("Save connection settings before testing.");
						const version = await this.plugin.testSavedConnection();
						this.display();
						new Notice(`Connected to SolScribe v${version}`);
					} catch (err) {
						new Notice(
							`Connection failed: ${err instanceof Error ? err.message : String(err)}`,
						);
					} finally {
						btn.setDisabled(false);
					}
				}),
			);

		new Setting(containerEl).setName("Transcripts").setHeading();

		new Setting(containerEl)
			.setName("Transcript folder")
			.setDesc("Vault folder where imported transcripts are created.")
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_SETTINGS.transcriptFolder)
					.setValue(this.plugin.settings.transcriptFolder)
					.onChange(async (value) => {
						this.plugin.settings.transcriptFolder = value;
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl)
			.setName("Note content")
			.setDesc(
				"What an imported note holds. Summary is the LLM report (summary, key points, decisions, follow-ups); Transcript is the raw speaker-attributed text.",
			)
			.addDropdown((dropdown) =>
				dropdown
					.addOption("summary", "Summary + key points")
					.addOption("transcript", "Full transcript")
					.addOption("both", "Summary, then transcript")
					.setValue(this.plugin.settings.noteContent)
					.onChange(async (value) => {
						this.plugin.settings.noteContent = value as NoteContent;
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl)
			.setName("Auto-sync new transcriptions")
			.setDesc(
				"Periodically import new transcriptions. Turning it on starts from now.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.autoSyncEnabled)
					.onChange(async (value) => {
						this.plugin.settings.autoSyncEnabled = value;
						if (value) {
							this.plugin.resetSync();
						}
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl)
			.setName("Auto-sync interval (minutes)")
			.addSlider((slider) =>
				slider
					.setLimits(5, 240, 5)
					.setValue(this.plugin.settings.autoSyncIntervalMinutes)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.autoSyncIntervalMinutes = value;
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl)
			.setName("Skip flagged transcriptions")
			.setDesc(
				"Auto-sync only: don't import transcriptions the hallucination detector flagged.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.autoSyncSkipFlagged)
					.onChange(async (value) => {
						this.plugin.settings.autoSyncSkipFlagged = value;
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl).setName("Daily digest").setHeading();

		new Setting(containerEl)
			.setName("Digest folder")
			.setDesc("Vault folder for standalone digest notes (one per day).")
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_SETTINGS.digestFolder)
					.setValue(this.plugin.settings.digestFolder)
					.onChange(async (value) => {
						this.plugin.settings.digestFolder = value;
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl)
			.setName("Append to daily note")
			.setDesc(
				"Write the digest into that day's daily note (falls back to the digest folder when the daily note doesn't exist).",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.appendDigestToDailyNote)
					.onChange(async (value) => {
						this.plugin.settings.appendDigestToDailyNote = value;
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl)
			.setName("Minimum score")
			.setDesc("Include only digest items scoring at least this (0 = all).")
			.addSlider((slider) =>
				slider
					.setLimits(0, 10, 1)
					.setValue(this.plugin.settings.minScore)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.minScore = value;
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl)
			.setName("Category filter")
			.setDesc(
				"Comma-separated categories to keep in the digest, e.g. Work, Personal. Empty keeps everything.",
			)
			.addText((text) =>
				text
					.setPlaceholder("Work, Personal")
					.setValue(this.plugin.settings.categoryFilter)
					.onChange(async (value) => {
						this.plugin.settings.categoryFilter = value;
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl)
			.setName("Reflection narrative")
			.setDesc(
				"Ask the server for the LLM-synthesized reflection (one LLM call per pull).",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.synthesizeReflection)
					.onChange(async (value) => {
						this.plugin.settings.synthesizeReflection = value;
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl)
			.setName("Auto-pull daily digest")
			.setDesc(
				"Once per day, pull yesterday's digest automatically (a full day, matching the server's scheduled digest).",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.autoPullDigest)
					.onChange(async (value) => {
						this.plugin.settings.autoPullDigest = value;
						await this.plugin.savePluginData();
					}),
			);

		new Setting(containerEl)
			.setName("Auto-pull after hour")
			.setDesc("Local hour of day after which the auto-pull may fire.")
			.addSlider((slider) =>
				slider
					.setLimits(0, 23, 1)
					.setValue(this.plugin.settings.digestPullHour)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.digestPullHour = value;
						await this.plugin.savePluginData();
					}),
			);
	}
}
