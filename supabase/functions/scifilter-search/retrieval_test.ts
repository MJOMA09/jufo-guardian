import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { fetchOpenAlex, RetrievalError, type Diagnostic } from "./retrieval.ts";
import { createSearchHandler } from "./handler.ts";
import { enrichPapers } from "./index.ts";

const work = {
  id: "https://openalex.org/W123", title: "Artificial intelligence in science",
  doi: "https://doi.org/10.1234/example", publication_year: 2023,
  authorships: [{ author: { display_name: "Research Author" } }],
  primary_location: { source: { display_name: "Science Journal" } },
  abstract_inverted_index: { Artificial: [0], intelligence: [1] },
  cited_by_count: 12, concepts: [{ display_name: "Computer science" }],
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const fetcher = (fn: (url: URL, init?: RequestInit) => Response | Promise<Response>): typeof fetch =>
  ((url: string | URL | Request, init?: RequestInit) => Promise.resolve(fn(new URL(String(url)), init))) as typeof fetch;
const options = (fn: typeof fetch, log: Diagnostic[] = []) => ({ requestId: "regression-request", fetcher: fn, log: (entry: Diagnostic) => log.push(entry) });
const noAI = async () => new Map<string, { score: number; reason: string }>();
const makeHandler = (fn: typeof fetch, enrich = (papers: Parameters<typeof enrichPapers>[0], query: string, domain?: string) => enrichPapers(papers, query, domain, noAI)) =>
  createSearchHandler({ authenticate: async () => true, enrich, retrievalOptions: options(fn) });
const post = (body: unknown) => new Request("https://sifter.test/search", { method: "POST", body: JSON.stringify(body) });

Deno.test("broad search returns normalized papers and structured success diagnostics", async () => {
  const logs: Diagnostic[] = [];
  const papers = await fetchOpenAlex({ query: "Artificial intelligence" }, options(fetcher(url => {
    assertEquals(url.pathname, "/works");
    assertEquals(url.searchParams.get("search"), "Artificial intelligence");
    assertEquals(url.searchParams.get("filter"), null);
    return json({ results: [work] });
  }), logs));
  assertEquals(papers.length, 1);
  assertEquals(papers[0].doi, "10.1234/example");
  assertEquals(papers[0].abstract, "Artificial intelligence");
  assertEquals(logs[0].request_id, "regression-request");
  assertEquals(logs[0].upstream_status, 200);
  assertEquals(logs[0].result_count, 1);
  assert(logs[0].response_time_ms >= 0);
});

Deno.test("year filters use supported date bounds", async () => {
  await fetchOpenAlex({ query: "AI", yearFrom: 2020, yearTo: 2026 }, options(fetcher(url => {
    assertEquals(url.searchParams.get("filter"), "from_publication_date:2020-01-01,to_publication_date:2026-12-31");
    return json({ results: [work] });
  })));
});

Deno.test("domain names resolve exactly and filter works by concepts.id", async () => {
  const calls: string[] = [];
  await fetchOpenAlex({ query: "AI", domain: "Computer Science" }, options(fetcher(url => {
    calls.push(url.pathname);
    if (url.pathname === "/concepts") return json({ results: [{ id: "https://openalex.org/C41008148", display_name: "Computer science" }] });
    assertEquals(url.searchParams.get("filter"), "concepts.id:C41008148");
    assert(!url.toString().includes("display_name.search"));
    return json({ results: [work] });
  })));
  assertEquals(calls, ["/concepts", "/works"]);
});

Deno.test("domain IDs avoid subject lookup and compose with year filters", async () => {
  await fetchOpenAlex({ query: "AI", domain: "C41008148", yearFrom: 2020 }, options(fetcher(url => {
    assertEquals(url.pathname, "/works");
    assertEquals(url.searchParams.get("filter"), "from_publication_date:2020-01-01,concepts.id:C41008148");
    return json({ results: [work] });
  })));
});

for (const subjects of [[], [{ id: "https://openalex.org/C1", display_name: "Computer science" }, { id: "https://openalex.org/C2", display_name: "Computer science" }]]) {
  Deno.test(`unresolved or ambiguous domain (${subjects.length} matches) is a 422 error, not zero papers`, async () => {
    const response = await makeHandler(fetcher(() => json({ results: subjects })))(post({ query: "AI", domain: "Computer science" }));
    const body = await response.json();
    assertEquals(response.status, 422);
    assertEquals(body.code, "DOMAIN_NOT_RESOLVED");
    assertEquals(body.papers, undefined);
  });
}

for (const [status, code, expectedStatus] of [
  [400, "OPENALEX_HTTP_ERROR", 502], [401, "OPENALEX_AUTH_ERROR", 502],
  [403, "OPENALEX_AUTH_ERROR", 502], [402, "OPENALEX_QUOTA_ERROR", 503],
  [409, "OPENALEX_QUOTA_ERROR", 503], [429, "OPENALEX_QUOTA_ERROR", 503],
  [500, "OPENALEX_HTTP_ERROR", 502], [503, "OPENALEX_HTTP_ERROR", 502],
] as const) {
  Deno.test(`upstream ${status} is explicit ${expectedStatus}, not successful zero results`, async () => {
    const logs: Diagnostic[] = [];
    const handler = createSearchHandler({ authenticate: async () => true, enrich: async papers => papers,
      retrievalOptions: options(fetcher(() => json({ error: "sensitive upstream text" }, status)), logs) });
    const response = await handler(post({ query: "AI" }));
    const body = await response.json();
    assertEquals(response.status, expectedStatus);
    assertEquals(body.code, code);
    assertEquals(body.upstream_status, status);
    assertEquals(body.papers, undefined);
    assertEquals(response.headers.get("X-Request-ID"), body.request_id);
    assertEquals(logs[0].request_id, body.request_id);
    assertEquals(logs[0].upstream_status, status);
    assertEquals(logs[0].result_count, null);
    assertEquals(logs[0].error_code, code);
    assert(!JSON.stringify(body).includes("sensitive upstream text"));
    assert(response.headers.has("Access-Control-Allow-Origin"));
  });
}

for (const invalid of [{}, { results: null }, { results: {} }, { results: [{ id: "bad", title: "AI" }] }, { results: [{ ...work, authorships: "invalid" }] }]) {
  Deno.test(`invalid upstream structure ${JSON.stringify(invalid).slice(0, 60)} is rejected`, async () => {
    const response = await makeHandler(fetcher(() => json(invalid)))(post({ query: "AI" }));
    const body = await response.json();
    assertEquals(response.status, 502);
    assertEquals(body.code, "OPENALEX_INVALID_RESPONSE");
    assertEquals(body.papers, undefined);
  });
}

Deno.test("malformed JSON is an explicit upstream failure", async () => {
  const response = await makeHandler(fetcher(() => new Response("not json")))(post({ query: "AI" }));
  assertEquals(response.status, 502);
  assertEquals((await response.json()).code, "OPENALEX_INVALID_RESPONSE");
});

Deno.test("network failure is not zero results", async () => {
  const response = await makeHandler(fetcher(() => { throw new TypeError("network unavailable"); }))(post({ query: "AI" }));
  assertEquals(response.status, 502);
  assertEquals((await response.json()).code, "OPENALEX_NETWORK_ERROR");
});

Deno.test("timeout aborts retrieval and returns a diagnostic failure", async () => {
  const logs: Diagnostic[] = [];
  await assertRejects(() => fetchOpenAlex({ query: "AI" }, {
    ...options(fetcher((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    })), logs), timeoutMs: 1,
  }), RetrievalError, "too long");
  assertEquals(logs[0].error_code, "OPENALEX_TIMEOUT");
  assertEquals(logs[0].result_count, null);
});

Deno.test("genuine zero matches return 200 and skip AI enrichment", async () => {
  let scored = false;
  const response = await makeHandler(fetcher(() => json({ results: [] })), async () => { scored = true; return []; })(post({ query: "AI" }));
  const body = await response.json();
  assertEquals(response.status, 200);
  assertEquals(body.papers, []);
  assertEquals(scored, false);
});

Deno.test("AI scoring failure preserves retrieved papers with heuristic relevance", async () => {
  const papers = await fetchOpenAlex({ query: "Artificial intelligence" }, options(fetcher(() => json({ results: [work] }))));
  const enriched = await enrichPapers(papers, "Artificial intelligence", undefined, async () => { throw new Error("AI unavailable"); });
  assertEquals(enriched.length, 1);
  assertEquals(enriched[0].doi, papers[0].doi);
  assert(enriched[0].relevance_score > 0);
  assert(["High", "Medium", "Low"].includes(enriched[0].relevance));
  assert(enriched[0].explanation.includes("keywords matched"));
});

for (const invalid of [{ query: "" }, { query: "AI", yearFrom: 2026, yearTo: 2020 }, { query: "AI", yearFrom: "2020" }]) {
  Deno.test(`invalid request ${JSON.stringify(invalid)} is rejected before retrieval`, async () => {
    let called = false;
    const response = await makeHandler(fetcher(() => { called = true; return json({ results: [] }); }))(post(invalid));
    assertEquals(response.status, 400);
    await response.text();
    assertEquals(called, false);
  });
}

Deno.test("missing authentication is rejected before retrieval", async () => {
  let called = false;
  const response = await createSearchHandler({ authenticate: async () => false,
    retrieve: async () => { called = true; return []; }, enrich: async papers => papers })(post({ query: "AI" }));
  assertEquals(response.status, 401);
  await response.text();
  assertEquals(called, false);
});

Deno.test("optional OpenAlex key is sent only upstream and excluded from diagnostics", async () => {
  const logs: Diagnostic[] = [];
  await fetchOpenAlex({ query: "AI" }, { ...options(fetcher(url => {
    assertEquals(url.searchParams.get("api_key"), "unit-test-only");
    return json({ results: [] });
  }), logs), apiKey: "unit-test-only" });
  assert(!JSON.stringify(logs).includes("unit-test-only"));
});
