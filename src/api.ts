import { requestUrl } from "obsidian";
import type {
	Digest,
	HealthResponse,
	TranscriptionListResponse,
	TranscriptReport,
} from "./types";

export interface ClientConfig {
	serverUrl: string;
	apiKey: string;
}

/**
 * Use Obsidian's native requestUrl on desktop and mobile. The configured
 * endpoint must use HTTPS; there is no certificate-verification bypass.
 */
export class SolScribeClient {
	constructor(private readonly config: () => ClientConfig) {}

	private baseUrl(): string {
		const raw = this.config().serverUrl.trim();
		if (raw === "") {
			throw new Error("SolScribe server URL is not configured.");
		}
		const invalid = "Enter a valid HTTPS server URL without credentials, query, or fragment.";
		if (/[\s\u0000-\u001f\u007f\\?#]/.test(raw) || raw.startsWith("/")) {
			throw new Error(invalid);
		}
		if (/^http:\/\//i.test(raw)) {
			throw new Error("HTTP is not supported: it would send your API key unencrypted. Configure HTTPS on your SolScribe server.");
		}
		const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "https://" + raw;
		if (!/^https:\/\/[^/]/i.test(candidate) || /^https:\/\/[^/]*@/i.test(candidate)) {
			throw new Error(invalid);
		}
		let url: URL;
		try {
			url = new URL(candidate);
		} catch {
			throw new Error(invalid);
		}
		if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
			throw new Error(invalid);
		}
		return url.origin + url.pathname.replace(/\/+$/, "") + "/api/v1";
	}

	private async fetchRaw(url: string, key: string): Promise<{ status: number; text: string }> {
		try {
			return await requestUrl({
				url,
				method: "GET",
				headers: { "X-API-Key": key },
				throw: false,
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			if (/cert(?:ificate)?|self.signed|unable.to.verify/i.test(detail)) {
				throw new Error("TLS certificate verification failed. Configure a certificate your device trusts, with a hostname matching the server URL, then test again.");
			}
			throw error;
		}
	}

	private async request(path: string): Promise<string> {
		const key = this.config().apiKey.trim();
		if (key === "") {
			throw new Error("SolScribe API key is not configured.");
		}
		const resp = await this.fetchRaw(this.baseUrl() + path, key);
		if (resp.status < 200 || resp.status >= 300) {
			let detail = `HTTP ${resp.status}`;
			try {
				const body = JSON.parse(resp.text) as {
					error?: string;
					message?: string;
				};
				detail = body.error ?? body.message ?? detail;
			} catch {
				// Non-JSON error body; keep the status-code message.
			}
			throw new Error(`SolScribe request failed: ${detail} (${resp.status})`);
		}
		return resp.text;
	}

	private async requestJson<T>(path: string): Promise<T> {
		return JSON.parse(await this.request(path)) as T;
	}

	async health(): Promise<HealthResponse> {
		return this.requestJson<HealthResponse>("/health");
	}

	/** Newest-first page of transcriptions (server default sort). */
	async listRecentTranscriptions(
		limit = 50,
		page = 1,
	): Promise<TranscriptionListResponse> {
		return this.requestJson<TranscriptionListResponse>(
			`/transcriptions?limit=${limit}&page=${page}&order=desc`,
		);
	}

	/** Vault-ready Markdown export: frontmatter + speaker-attributed segments. */
	async exportMarkdown(id: string): Promise<string> {
		return this.request(
			`/transcriptions/${encodeURIComponent(id)}/export?format=md`,
		);
	}

	/**
	 * The transcript's LLM report (summary, key points, decisions, follow-ups).
	 * The server generates and caches it on first request, so the initial call
	 * for a transcript can take several seconds.
	 */
	async getReport(id: string): Promise<TranscriptReport> {
		return this.requestJson<TranscriptReport>(
			`/transcriptions/${encodeURIComponent(id)}/report`,
		);
	}

	async getDigest(
		date: string,
		synthesize: boolean,
		minScore: number,
	): Promise<Digest> {
		const params = new URLSearchParams({ date });
		if (synthesize) {
			params.set("synthesize", "true");
		}
		if (minScore > 0) {
			params.set("min_score", String(minScore));
		}
		return this.requestJson<Digest>(`/digest?${params.toString()}`);
	}

	/**
	 * Validates connectivity and the API key in one shot: health is public,
	 * so a 1-item list call proves the key actually authenticates.
	 */
	async testConnection(): Promise<string> {
		const health = await this.health();
		await this.listRecentTranscriptions(1, 1);
		return health.version;
	}
}
