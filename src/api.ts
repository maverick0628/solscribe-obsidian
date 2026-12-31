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
	httpConsentOrigin: string;
}

export interface ServerEndpoint {
	url: string;
	baseUrl: string;
	origin: string;
	insecure: boolean;
}

function hasControlCharacter(text: string): boolean {
	return [...text].some((char) => char < " " || char === "\u007f");
}

/** New input defaults to HTTPS; legacy migration explicitly chooses HTTP. */
export function parseEndpoint(input: string, defaultScheme: "https" | "http" = "https"): ServerEndpoint {
	const raw = input.trim();
	if (!raw) throw new Error("SolScribe server URL is not configured.");
	const invalid = "Enter a valid HTTP or HTTPS server URL without credentials, query, or fragment.";
	if (/[\s\\?#]/.test(raw) || hasControlCharacter(raw) || raw.startsWith("/") ||
		(/^https?:/i.test(raw) && !/^https?:\/\//i.test(raw))) throw new Error(invalid);
	const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : defaultScheme + "://" + raw;
	if (!/^https?:\/\/[^/]/i.test(candidate) || /^https?:\/\/[^/]*@/i.test(candidate)) throw new Error(invalid);
	let url: URL;
	try { url = new URL(candidate); } catch { throw new Error(invalid); }
	if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error(invalid);
	const address = url.origin + url.pathname.replace(/\/+$/, "");
	return { url: address, baseUrl: address + "/api/v1", origin: url.origin, insecure: url.protocol === "http:" };
}

/**
 * Use Obsidian's native requestUrl on desktop and mobile. HTTPS is verified;
 * explicit HTTP is permitted only for an origin the user has accepted.
 */
export class SolScribeClient {
	constructor(private readonly config: () => ClientConfig) {}

	private endpoint(config: ClientConfig): ServerEndpoint {
		const endpoint = parseEndpoint(config.serverUrl);
		if (endpoint.insecure && config.httpConsentOrigin !== endpoint.origin) {
			throw new Error("HTTP sends your API key and transcripts unencrypted. Allow HTTP for this server in SolScribe settings, or configure HTTPS.");
		}
		if (!config.apiKey.trim()) throw new Error("SolScribe API key is not configured.");
		return endpoint;
	}

	isConnectionReady(): boolean {
		try { this.endpoint(this.config()); return true; } catch { return false; }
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
			if (/ERR_(?:TLS_)?CERT_|CERT_(?:HAS_EXPIRED|AUTHORITY_INVALID|COMMON_NAME_INVALID)|SELF_SIGNED_CERT|self.signed certificate|certificate has expired|certificate is not yet valid|hostname\/IP does not match certificate|unable to verify (?:the )?(?:first|leaf) certificate|unable to get local issuer certificate/i.test(detail)) {
				throw new Error("TLS certificate verification failed. Configure a certificate your device trusts, with a hostname matching the server URL, then test again. The certificate a SolScribe server makes for itself is not trusted; the plugin's README lists the ways to connect.");
			}
			if (/ERR_SSL_PROTOCOL_ERROR|wrong version number|EPROTO/i.test(detail) && url.startsWith("https://")) {
				throw new Error("The server did not answer with HTTPS. If it only supports HTTP, enter http:// explicitly and allow HTTP in SolScribe settings.");
			}
			throw error;
		}
	}

	private async request(path: string): Promise<string> {
		const config = this.config();
		const endpoint = this.endpoint(config);
		const resp = await this.fetchRaw(endpoint.baseUrl + path, config.apiKey.trim());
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
		const initial = this.config();
		const health = await this.health();
		const current = this.config();
		if (current.serverUrl !== initial.serverUrl || current.apiKey !== initial.apiKey || current.httpConsentOrigin !== initial.httpConsentOrigin) {
			throw new Error("Connection settings changed during the test. Save and test again.");
		}
		await this.listRecentTranscriptions(1, 1);
		return health.version;
	}
}
