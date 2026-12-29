/**
 * Wire types for the SolScribe REST API (/api/v1).
 * Field names mirror the Go JSON tags exactly.
 */

export interface TranscriptionSummary {
	id: string;
	title: string;
	duration_seconds: number;
	status: string;
	created_at: string;
	updated_at: string;
	language?: string;
	summary?: string;
	speaker_count?: number;
	quality_flag?: string;
	quality_reason?: string;
}

export interface TranscriptionListResponse {
	transcriptions: TranscriptionSummary[];
	total: number;
	page: number;
	limit: number;
	total_pages: number;
}

export interface DigestItem {
	id: string;
	title: string;
	created_at: string;
	duration_seconds: number;
	category?: string;
	score?: number;
	summary?: string;
	quality_flag?: string;
	quality_reason?: string;
}

export interface Digest {
	date: string;
	generated_at: string;
	transcription_count: number;
	total_duration_seconds: number;
	categories?: string[];
	reflection?: string;
	items: DigestItem[];
}

export interface HealthResponse {
	status: string;
	version: string;
}

/** Server-generated LLM analysis of a transcript (GET .../report). */
export interface TranscriptReport {
	id: string;
	transcription_id: string;
	summary: string;
	key_points: string[];
	decisions: string[];
	follow_ups: string[];
	llm_model: string;
	generated_at: string;
}

/** The summary the server returns when the LLM analysis is unavailable. */
export const REPORT_UNAVAILABLE = "AI analysis unavailable.";
