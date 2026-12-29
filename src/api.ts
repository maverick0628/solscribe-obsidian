import { Platform, requestUrl } from "obsidian";
import type {
	Digest,
	HealthResponse,
	TranscriptionListResponse,
	TranscriptReport,
} from "./types";

export interface ClientConfig {
	serverUrl: string;
	apiKey: string;
	/** Desktop only: accept a self-signed TLS certificate on the server. */
	allowSelfSignedCerts: boolean;
}

interface SimpleResponse {
	status: number;
	text: string;
}

/** Minimal shape of node:https we use — typed by hand, no @types/node in src. */
interface NodeHttps {
	request(
		url: string,
		options: {
			method: string;
			headers: Record<string, string>;
			rejectUnauthorized: boolean;
		},
		callback: (res: {
			statusCode?: number;
			setEncoding(encoding: string): void;
			on(event: "data", fn: (chunk: string) => void): void;
			on(event: "end", fn: () => void): void;
		}) => void,
	): {
		on(event: "error", fn: (err: Error) => void): void;
		end(): void;
	};
}

/**
 * node:https, available in Obsidian's desktop (Electron) renderer only.
 * Returns null on mobile or if require is unavailable.
 */
function getNodeHttps(): NodeHttps | null {
	const holder = globalThis as { require?: (mod: string) => unknown };
	if (typeof holder.require !== "function") {
		return null;
	}
	try {
		return holder.require("https") as NodeHttps;
	} catch {
		return null;
	}
}

/**
 * Requests via node:https with certificate verification disabled — the opt-in
 * path for self-hosted servers on self-signed TLS, which Obsidian's own
 * requestUrl rejects (net::ERR_CERT_AUTHORITY_INVALID).
 */
function nodeRequest(
	https: NodeHttps,
	url: string,
	headers: Record<string, string>,
): Promise<SimpleResponse> {
	return new Promise((resolve, reject) => {
		const req = https.request(
			url,
			{ method: "GET", headers, rejectUnauthorized: false },
			(res) => {
				res.setEncoding("utf8");
				let text = "";
				res.on("data", (chunk) => {
					text += chunk;
				});
				res.on("end", () => {
					resolve({ status: res.statusCode ?? 0, text });
				});
			},
		);
		req.on("error", reject);
		req.end();
	});
}

/**
 * Thin client for the SolScribe REST API. Uses Obsidian's requestUrl (CORS-
 * free) by default; with "trust self-signed certificates" enabled on desktop,
 * https:// requests go through node:https so a self-signed LAN server works.
 */
export class SolScribeClient {
	constructor(private readonly config: () => ClientConfig) {}

	private baseUrl(): string {
		const raw = this.config().serverUrl.trim().replace(/\/+$/, "");
		if (raw === "") {
			throw new Error("SolScribe server URL is not configured.");
		}
		const url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
		return `${url}/api/v1`;
	}

	private async fetchRaw(url: string, key: string): Promise<SimpleResponse> {
		if (
			this.config().allowSelfSignedCerts &&
			Platform.isDesktopApp &&
			url.startsWith("https://")
		) {
			const https = getNodeHttps();
			if (https !== null) {
				return nodeRequest(https, url, { "X-API-Key": key });
			}
		}
		return requestUrl({
			url,
			method: "GET",
			headers: { "X-API-Key": key },
			throw: false,
		});
	}

	private async request(path: string): Promise<string> {
		const key = this.config().apiKey.trim();
		if (key === "") {
			throw new Error("SolScribe API key is not configured.");
		}
		const resp = await this.fetchRaw(this.baseUrl() + path, key);
		if (resp.status >= 400) {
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
