/**
 * SerpAPI backend — Google results via serpapi.com, needs API key.
 * Endpoint: GET https://serpapi.com/search.json?engine=google&q=...&num=...&api_key=...
 *
 * Security: SerpAPI requires the key as a query parameter, so the request URL
 * is a secret. The URL object never leaves this module, and thrown errors use
 * fixed categories only — no request URL, remote payload/error text or fetch
 * cause is ever included in a message.
 */

import { timeoutSignal } from "../utils.js";
import type { SearchResult } from "../types.js";

export const SERPAPI_ENDPOINT = "https://serpapi.com/search.json";
export const SERPAPI_MAX_RESULTS = 100;

function clampNum(numResults: number): number {
	const n = Number.isFinite(numResults) ? Math.floor(numResults) : 10;
	return Math.min(Math.max(n, 1), SERPAPI_MAX_RESULTS);
}

function usableHttpUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;
	try {
		const u = new URL(value);
		if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
		if (!u.hostname) return undefined;
		return u.toString();
	} catch {
		return undefined;
	}
}

/**
 * Parse a SerpAPI Google response. Throws a fixed-category error for malformed
 * payloads; returns [] for a valid response that simply has no organic results.
 */
export function parseSerpApi(data: unknown, numResults: number): SearchResult[] {
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		throw new Error("SerpAPI malformed response");
	}
	const obj = data as Record<string, unknown>;
	if ("error" in obj && obj.error !== undefined && obj.error !== null) {
		// SerpAPI reports both real errors and "no results" through `error`.
		// Never surface the remote text; only classify.
		const status = (obj.search_metadata as Record<string, unknown> | undefined)?.status;
		const info = obj.search_information as Record<string, unknown> | undefined;
		if (status === "Success" && info?.organic_results_state === "Fully empty") return [];
		throw new Error("SerpAPI error response");
	}
	const organic = obj.organic_results;
	if (organic === undefined) {
		// A valid but empty search omits organic_results entirely.
		const meta = obj.search_metadata;
		if (meta && typeof meta === "object") return [];
		throw new Error("SerpAPI malformed response");
	}
	if (!Array.isArray(organic)) throw new Error("SerpAPI malformed response");

	const limit = clampNum(numResults);
	const results: SearchResult[] = [];
	for (const item of organic) {
		if (results.length >= limit) break;
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		const url = usableHttpUrl(r.link);
		if (!url) continue;
		const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : url;
		const snippet = typeof r.snippet === "string" ? r.snippet : "";
		results.push({ title, url, snippet });
	}
	return results;
}

export async function searchSerpApi(
	query: string,
	numResults: number,
	apiKey: string,
	signal?: AbortSignal,
): Promise<{ results: SearchResult[] }> {
	const num = clampNum(numResults);
	let response: Response;
	try {
		const url = new URL(SERPAPI_ENDPOINT);
		url.searchParams.set("engine", "google");
		url.searchParams.set("q", query);
		url.searchParams.set("num", String(num));
		url.searchParams.set("api_key", apiKey);
		response = await fetch(url, {
			method: "GET",
			headers: { Accept: "application/json" },
			signal: timeoutSignal(signal),
		});
	} catch (err) {
		const name = (err as { name?: unknown } | null)?.name;
		if (name === "AbortError") throw new Error("SerpAPI request aborted");
		if (name === "TimeoutError") throw new Error("SerpAPI request timed out");
		throw new Error("SerpAPI network error");
	}

	if (!response.ok) {
		// Drain without reading into any message.
		await response.body?.cancel().catch(() => {});
		const s = response.status;
		const category =
			s === 401 || s === 403 ? "authentication failed"
			: s === 429 ? "rate limited"
			: s >= 500 ? "server error"
			: "request rejected";
		throw new Error(`SerpAPI ${category} (HTTP ${s})`);
	}

	let data: unknown;
	try {
		data = await response.json();
	} catch {
		throw new Error("SerpAPI malformed response");
	}
	return { results: parseSerpApi(data, num) };
}
