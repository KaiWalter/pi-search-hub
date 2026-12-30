/**
 * Unit tests for the SerpAPI backend (distinct from Serper).
 *
 * Covers request shape, result parsing/limits, strict malformed-vs-empty
 * handling, fixed error categories that never leak the api_key / request URL /
 * remote text, registry + credential wiring, tool enum registration, and that
 * the existing Serper backend is unchanged.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@earendil-works/pi-coding-agent", () => ({
	AuthStorage: { create: () => ({ getApiKey: async () => undefined }) },
}));

vi.mock("@earendil-works/pi-ai", () => ({
	getModel: () => ({ id: "unused" }),
	streamOpenAICodexResponses: () => { throw new Error("unused"); },
	StringEnum: (values: readonly string[], options?: Record<string, unknown>) => ({ enum: values, ...options }),
}));

import { searchSerpApi, parseSerpApi, SERPAPI_ENDPOINT } from "../extensions/backends/serpapi.js";
import { searchSerper } from "../extensions/backends/serper.js";
import { BACKEND_DEFS } from "../extensions/backends/registry.js";
import { FALLBACK_ENV_MAP, resolveBackendKey } from "../extensions/credentials.js";
import type { SearchConfig } from "../extensions/types.js";

const SECRET = "SENTINEL_serpapi_secret_key_9f8e7d6c";

function okJson(body: unknown): Response {
	return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function errorText(status: number, text: string): Response {
	return {
		ok: false,
		status,
		text: async () => text,
		json: async () => JSON.parse(text),
		body: { cancel: async () => {} },
	} as unknown as Response;
}

async function captureError(p: Promise<unknown>): Promise<Error> {
	try {
		await p;
	} catch (err) {
		return err as Error;
	}
	throw new Error("expected rejection");
}

function assertNoLeak(err: Error) {
	const dump = `${err.message}\n${err.stack ?? ""}\n${String((err as { cause?: unknown }).cause ?? "")}\n${JSON.stringify(err)}`;
	expect(dump).not.toContain(SECRET);
	expect(dump).not.toContain("serpapi.com/search");
	expect(dump).not.toContain("api_key");
	expect((err as { cause?: unknown }).cause).toBeUndefined();
}

describe("searchSerpApi request", () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;
	beforeEach(() => { fetchSpy = vi.spyOn(global, "fetch"); });
	afterEach(() => { fetchSpy.mockRestore(); });

	it("GETs the fixed HTTPS endpoint with engine/q/num/api_key", async () => {
		fetchSpy.mockResolvedValueOnce(okJson({ search_metadata: { status: "Success" }, organic_results: [] }));
		await searchSerpApi("rust async", 7, SECRET);

		const [input, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
		const url = new URL(String(input));
		expect(`${url.origin}${url.pathname}`).toBe(SERPAPI_ENDPOINT);
		expect(url.protocol).toBe("https:");
		expect(url.searchParams.get("engine")).toBe("google");
		expect(url.searchParams.get("q")).toBe("rust async");
		expect(url.searchParams.get("num")).toBe("7");
		expect(url.searchParams.get("api_key")).toBe(SECRET);
		expect(init.method).toBe("GET");
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});

	it("bounds num to 1..100", async () => {
		fetchSpy.mockResolvedValue(okJson({ search_metadata: {}, organic_results: [] }));
		await searchSerpApi("q", 500, SECRET);
		await searchSerpApi("q", 0, SECRET);
		await searchSerpApi("q", Number.NaN, SECRET);
		const nums = fetchSpy.mock.calls.map((c: unknown[]) => new URL(String(c[0])).searchParams.get("num"));
		expect(nums).toEqual(["100", "1", "10"]);
	});

	it("maps organic_results and respects the requested limit", async () => {
		const organic = Array.from({ length: 8 }, (_, i) => ({
			title: `T${i}`, link: `https://example.com/${i}`, snippet: `S${i}`,
		}));
		fetchSpy.mockResolvedValueOnce(okJson({ search_metadata: {}, organic_results: organic }));
		const { results } = await searchSerpApi("q", 3, SECRET);
		expect(results).toEqual([
			{ title: "T0", url: "https://example.com/0", snippet: "S0" },
			{ title: "T1", url: "https://example.com/1", snippet: "S1" },
			{ title: "T2", url: "https://example.com/2", snippet: "S2" },
		]);
	});

	it("passes the caller abort signal through (combined with timeout)", async () => {
		const ctrl = new AbortController();
		fetchSpy.mockImplementationOnce(async (_u: unknown, init: unknown) => {
			const sig = (init as RequestInit).signal!;
			ctrl.abort();
			expect(sig.aborted).toBe(true);
			throw Object.assign(new Error(`aborted fetching ${SERPAPI_ENDPOINT}?api_key=${SECRET}`), { name: "AbortError" });
		});
		const err = await captureError(searchSerpApi("q", 5, SECRET, ctrl.signal));
		expect(err.message).toBe("SerpAPI request aborted");
		assertNoLeak(err);
	});
});

describe("searchSerpApi errors never leak secrets", () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;
	beforeEach(() => { fetchSpy = vi.spyOn(global, "fetch"); });
	afterEach(() => { fetchSpy.mockRestore(); });

	it.each([
		[401, "SerpAPI authentication failed (HTTP 401)"],
		[403, "SerpAPI authentication failed (HTTP 403)"],
		[429, "SerpAPI rate limited (HTTP 429)"],
		[500, "SerpAPI server error (HTTP 500)"],
		[400, "SerpAPI request rejected (HTTP 400)"],
	])("HTTP %i → fixed category", async (status, expected) => {
		fetchSpy.mockResolvedValueOnce(errorText(status,
			JSON.stringify({ error: `Invalid API key ${SECRET} for https://serpapi.com/search.json?api_key=${SECRET}` })));
		const err = await captureError(searchSerpApi("q", 5, SECRET));
		expect(err.message).toBe(expected);
		assertNoLeak(err);
	});

	it("200 JSON error payload → fixed category, no remote text", async () => {
		fetchSpy.mockResolvedValueOnce(okJson({ error: `Invalid API key: ${SECRET}`, search_metadata: { status: "Error" } }));
		const err = await captureError(searchSerpApi("q", 5, SECRET));
		expect(err.message).toBe("SerpAPI error response");
		assertNoLeak(err);
		expect(err.message).not.toContain("Invalid API key");
	});

	it("network rejection whose message/cause contains the key → fixed category", async () => {
		const cause = new Error(`connect ECONNREFUSED https://serpapi.com/search.json?api_key=${SECRET}`);
		fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed", { cause }));
		const err = await captureError(searchSerpApi("q", 5, SECRET));
		expect(err.message).toBe("SerpAPI network error");
		assertNoLeak(err);
	});

	it("timeout → fixed category", async () => {
		fetchSpy.mockRejectedValueOnce(Object.assign(new Error(`timeout ${SECRET}`), { name: "TimeoutError" }));
		const err = await captureError(searchSerpApi("q", 5, SECRET));
		expect(err.message).toBe("SerpAPI request timed out");
		assertNoLeak(err);
	});

	it("invalid JSON body → malformed", async () => {
		fetchSpy.mockResolvedValueOnce({
			ok: true, status: 200,
			json: async () => { throw new SyntaxError(`Unexpected token in ${SECRET}`); },
		} as unknown as Response);
		const err = await captureError(searchSerpApi("q", 5, SECRET));
		expect(err.message).toBe("SerpAPI malformed response");
		assertNoLeak(err);
	});
});

describe("parseSerpApi strictness", () => {
	it("rejects non-object / array / null payloads", () => {
		for (const bad of [null, "x", 42, [], undefined]) {
			expect(() => parseSerpApi(bad, 10)).toThrow("SerpAPI malformed response");
		}
	});

	it("rejects non-array organic_results", () => {
		expect(() => parseSerpApi({ search_metadata: {}, organic_results: {} }, 10)).toThrow("SerpAPI malformed response");
	});

	it("rejects objects without organic_results or search_metadata", () => {
		expect(() => parseSerpApi({ foo: 1 }, 10)).toThrow("SerpAPI malformed response");
	});

	it("treats a valid empty search as [] (no organic_results / 'Fully empty')", () => {
		expect(parseSerpApi({ search_metadata: { status: "Success" } }, 10)).toEqual([]);
		expect(parseSerpApi({ search_metadata: { status: "Success" }, organic_results: [] }, 10)).toEqual([]);
		expect(parseSerpApi({
			search_metadata: { status: "Success" },
			search_information: { organic_results_state: "Fully empty" },
			error: "Google hasn't returned any results for this query.",
		}, 10)).toEqual([]);
	});

	it("keeps only usable http(s) links and falls back title→url", () => {
		const results = parseSerpApi({
			search_metadata: {},
			organic_results: [
				{ title: "js", link: "javascript:alert(1)" },
				{ title: "ftp", link: "ftp://example.com/x" },
				{ title: "rel", link: "/relative" },
				{ title: "none" },
				{ title: "num", link: 5 },
				null,
				{ link: "http://example.org/a", snippet: 3 },
				{ title: "ok", link: "https://example.com/b", snippet: "s" },
			],
		}, 10);
		expect(results).toEqual([
			{ title: "http://example.org/a", url: "http://example.org/a", snippet: "" },
			{ title: "ok", url: "https://example.com/b", snippet: "s" },
		]);
	});
});

describe("serpapi registration and credentials", () => {
	const saved = { ...process.env };
	afterEach(() => { process.env = { ...saved }; });

	it("is registered as a separate key-required backend", () => {
		const def = BACKEND_DEFS.serpapi;
		expect(def).toBeDefined();
		expect(def.label).toBe("SerpAPI");
		expect(def.needsKey).toBe(true);
		expect(def.needsKeyFromConfig).toBe(false);
		expect(def.optionalKey).toBe(false);
		expect(def.needsInstanceUrl).toBe(false);
		expect(def.setupLabel).toBeTruthy();
		// Existing backends preserved
		for (const b of ["duckduckgo", "serper", "youcom", "firecrawl", "tavily", "sofya"]) {
			expect(BACKEND_DEFS[b]).toBeDefined();
		}
		expect(BACKEND_DEFS.serper.label).toBe("Serper");
	});

	it("maps SEARCH_SERPAPI_API_KEY and keeps Serper's mapping", () => {
		expect(FALLBACK_ENV_MAP.serpapi).toBe("SEARCH_SERPAPI_API_KEY");
		expect(FALLBACK_ENV_MAP.serper).toBe("SEARCH_SERPER_API_KEY");
		process.env.SEARCH_SERPAPI_API_KEY = `  ${SECRET}  `;
		delete process.env.SEARCH_SERPER_API_KEY;
		const cfg = { backends: {} } as SearchConfig;
		expect(resolveBackendKey("serpapi", cfg)).toBe(SECRET);
		expect(resolveBackendKey("serper", cfg)).toBeUndefined();
	});

	it("is appended last so existing auto-enable/registry order is unchanged", () => {
		const envKeys = Object.keys(FALLBACK_ENV_MAP);
		expect(envKeys[envKeys.length - 1]).toBe("serpapi");
		expect(envKeys.indexOf("youcom")).toBeLessThan(envKeys.indexOf("serpapi"));
		expect(envKeys.indexOf("firecrawl")).toBeLessThan(envKeys.indexOf("serpapi"));
		const defKeys = Object.keys(BACKEND_DEFS);
		expect(defKeys[defKeys.length - 1]).toBe("serpapi");
	});

	it("registry runner forwards key and signal to searchSerpApi", async () => {
		const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(
			okJson({ search_metadata: {}, organic_results: [{ title: "a", link: "https://a.example/", snippet: "x" }] }));
		try {
			const res = await BACKEND_DEFS.serpapi.search("q", 5, { key: SECRET });
			expect(res.results).toEqual([{ title: "a", url: "https://a.example/", snippet: "x" }]);
			expect(new URL(String(fetchSpy.mock.calls[0][0])).hostname).toBe("serpapi.com");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("web_search tool enum includes serpapi and all prior backends", async () => {
		const tools: Array<{ name: string; parameters: any; description: string }> = [];
		const pi = new Proxy({}, {
			get: (_t, prop) => prop === "registerTool"
				? (t: any) => { tools.push(t); }
				: () => {},
		});
		const mod = await import("../extensions/search-hub.js");
		mod.default(pi as any);
		const ws = tools.find(t => t.name === "web_search")!;
		expect(ws).toBeDefined();
		const values: string[] = ws.parameters.properties.backend.enum;
		expect(values).toContain("serpapi");
		for (const b of ["duckduckgo", "jina", "marginalia", "serper", "tavily", "exa", "exa_mcp",
			"openai-codex", "brave", "brave-llm", "langsearch", "firecrawl", "websearchapi", "perplexity",
			"searxng", "linkup", "youcom", "fastcrw", "sofya", "auto"]) {
			expect(values).toContain(b);
		}
		expect(ws.description).toContain("SerpAPI");
	});
});

describe("Serper backend unchanged", () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;
	beforeEach(() => { fetchSpy = vi.spyOn(global, "fetch"); });
	afterEach(() => { fetchSpy.mockRestore(); });

	it("still POSTs to google.serper.dev with X-API-KEY header and JSON body", async () => {
		fetchSpy.mockResolvedValueOnce(okJson({ organic: [{ title: "t", link: "https://s.example/", snippet: "s" }] }));
		const { results } = await searchSerper("q", 150, "serper-key");
		const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe("https://google.serper.dev/search");
		expect(init.method).toBe("POST");
		expect((init.headers as Record<string, string>)["X-API-KEY"]).toBe("serper-key");
		expect(JSON.parse(init.body as string)).toEqual({ q: "q", num: 100 });
		expect(results[0]).toMatchObject({ title: "t", url: "https://s.example/" });
	});
});
