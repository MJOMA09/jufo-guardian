import { z } from "npm:zod@3.23.8";

export interface Paper {
  doi: string | null;
  title: string;
  authors: string;
  year: number | null;
  source: string;
  abstract: string;
  url: string;
  citations: number;
  concepts: string[];
}

export class RetrievalError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 502,
    public upstreamStatus: number | null = null,
  ) { super(message); }
}

const SubjectSchema = z.object({ id: z.string().url(), display_name: z.string() });
const WorkSchema = z.object({
  id: z.string().url(),
  title: z.string().nullable(),
  doi: z.string().nullable().optional(),
  publication_year: z.number().int().nullable().optional(),
  authorships: z.array(z.object({ author: z.object({ display_name: z.string().nullable().optional() }).nullable().optional() })).optional(),
  primary_location: z.object({ source: z.object({ display_name: z.string().nullable().optional() }).nullable().optional() }).nullable().optional(),
  abstract_inverted_index: z.record(z.array(z.number().int().min(0).max(200000))).nullable().optional(),
  cited_by_count: z.number().nonnegative().optional(),
  concepts: z.array(z.object({ display_name: z.string() })).optional(),
});
const WorksSchema = z.object({ results: z.array(WorkSchema) });
const SubjectsSchema = z.object({ results: z.array(SubjectSchema) });

export type Diagnostic = {
  event: "openalex_request";
  request_id: string;
  phase: "subject_lookup" | "works";
  upstream_status: number | null;
  response_time_ms: number;
  result_count: number | null;
  error_code?: string;
};
export type RetrievalOptions = {
  requestId: string;
  apiKey?: string;
  fetcher?: typeof fetch;
  log?: (entry: Diagnostic) => void;
  timeoutMs?: number;
};

function reconstructAbstract(inv?: Record<string, number[]> | null): string {
  if (!inv) return "";
  const words: string[] = [];
  for (const [word, positions] of Object.entries(inv)) {
    for (const position of positions) words[position] = word;
  }
  return words.filter(Boolean).join(" ");
}

async function request<T extends z.ZodTypeAny>(
  endpoint: string, params: URLSearchParams, schema: T,
  phase: Diagnostic["phase"], options: RetrievalOptions,
): Promise<z.infer<T>> {
  if (options.apiKey) params.set("api_key", options.apiKey);
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15000);
  let upstreamStatus: number | null = null;
  let resultCount: number | null = null;
  let errorCode: string | undefined;
  try {
    const response = await (options.fetcher ?? fetch)(`https://api.openalex.org/${endpoint}?${params}`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    upstreamStatus = response.status;
    // Consume the body, including failures, but never expose upstream text or credentials.
    const body = await response.text();
    if (!response.ok) {
      if ([401, 403].includes(response.status)) {
        throw new RetrievalError("OPENALEX_AUTH_ERROR", "OpenAlex rejected access. The app owner should check its API key configuration.", 502, response.status);
      }
      if ([402, 409, 429].includes(response.status)) {
        throw new RetrievalError("OPENALEX_QUOTA_ERROR", "OpenAlex's request allowance is temporarily unavailable. Please try again later or ask the app owner to configure an API key.", 503, response.status);
      }
      throw new RetrievalError("OPENALEX_HTTP_ERROR", "OpenAlex could not complete this search. Please try again later.", 502, response.status);
    }
    let json: unknown;
    try { json = JSON.parse(body); }
    catch { throw new RetrievalError("OPENALEX_INVALID_RESPONSE", "OpenAlex returned an unreadable response. Please try again later.", 502, response.status); }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new RetrievalError("OPENALEX_INVALID_RESPONSE", "OpenAlex returned an unexpected response. Please try again later.", 502, response.status);
    }
    resultCount = parsed.data.results.length;
    return parsed.data;
  } catch (error) {
    const failure = error instanceof RetrievalError ? error : new RetrievalError(
      controller.signal.aborted ? "OPENALEX_TIMEOUT" : "OPENALEX_NETWORK_ERROR",
      controller.signal.aborted ? "OpenAlex took too long to respond. Please try again." : "OpenAlex could not be reached. Please try again later.",
      controller.signal.aborted ? 504 : 502, upstreamStatus,
    );
    errorCode = failure.code;
    throw failure;
  } finally {
    clearTimeout(timer);
    (options.log ?? (entry => console.info(JSON.stringify(entry))))({
      event: "openalex_request", request_id: options.requestId, phase,
      upstream_status: upstreamStatus,
      response_time_ms: Math.round(performance.now() - started),
      result_count: resultCount,
      ...(errorCode ? { error_code: errorCode } : {}),
    });
  }
}

export async function fetchOpenAlex(
  input: { query: string; yearFrom?: number; yearTo?: number; domain?: string },
  options: RetrievalOptions,
): Promise<Paper[]> {
  const params = new URLSearchParams({ search: input.query, per_page: "25" });
  const filters: string[] = [];
  if (input.yearFrom) filters.push(`from_publication_date:${input.yearFrom}-01-01`);
  if (input.yearTo) filters.push(`to_publication_date:${input.yearTo}-12-31`);
  if (input.domain) {
    // Preserve the existing research-subject meaning, resolving names to supported IDs.
    let conceptId = input.domain.match(/^(?:https:\/\/openalex.org\/)?(C\d+)$/i)?.[1]?.toUpperCase();
    if (!conceptId) {
      const subjects = await request("concepts", new URLSearchParams({ search: input.domain, per_page: "25" }), SubjectsSchema, "subject_lookup", options);
      const normalized = input.domain.trim().toLowerCase();
      const exact = subjects.results.filter(subject => subject.display_name.trim().toLowerCase() === normalized);
      if (exact.length !== 1) {
        throw new RetrievalError("DOMAIN_NOT_RESOLVED", "The research domain could not be matched unambiguously. Use an exact subject name such as Computer science, or an OpenAlex concept ID.", 422);
      }
      conceptId = exact[0].id.match(/\/(C\d+)$/)?.[1];
      if (!conceptId) throw new RetrievalError("OPENALEX_INVALID_RESPONSE", "OpenAlex returned an unexpected subject identifier.");
    }
    filters.push(`concepts.id:${conceptId}`);
  }
  if (filters.length) params.set("filter", filters.join(","));
  const data = await request("works", params, WorksSchema, "works", options);
  return data.results.map((work: z.infer<typeof WorkSchema>): Paper => ({
    doi: work.doi ? work.doi.replace("https://doi.org/", "") : null,
    title: work.title || "Untitled",
    authors: (work.authorships ?? []).slice(0, 5).map(author => author.author?.display_name).filter(Boolean).join(", "),
    year: work.publication_year ?? null,
    source: work.primary_location?.source?.display_name || "Unknown",
    abstract: reconstructAbstract(work.abstract_inverted_index),
    url: work.doi || work.id,
    citations: work.cited_by_count ?? 0,
    concepts: (work.concepts ?? []).slice(0, 5).map(concept => concept.display_name),
  }));
}
