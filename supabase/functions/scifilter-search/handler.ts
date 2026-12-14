import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { z } from "npm:zod@3.23.8";
import { fetchOpenAlex, RetrievalError, type Paper, type RetrievalOptions } from "./retrieval.ts";

const BodySchema = z.object({
  query: z.string().trim().min(1).max(8000),
  yearFrom: z.number().int().min(1000).max(9999).optional(),
  yearTo: z.number().int().min(1000).max(9999).optional(),
  domain: z.string().trim().max(200).optional(),
}).refine(value => !value.yearFrom || !value.yearTo || value.yearFrom <= value.yearTo, {
  message: "Start year must not be later than end year.", path: ["yearFrom"],
});

type Dependencies = {
  authenticate: (request: Request) => Promise<boolean>;
  retrieve?: typeof fetchOpenAlex;
  enrich: (papers: Paper[], query: string, domain?: string) => Promise<unknown[]>;
  apiKey?: string;
  retrievalOptions?: Omit<RetrievalOptions, "requestId" | "apiKey">;
};

export function createSearchHandler(deps: Dependencies) {
  return async (request: Request): Promise<Response> => {
    if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
    const requestId = crypto.randomUUID();
    const respond = (body: object, status = 200) => new Response(JSON.stringify({ ...body, request_id: requestId }), {
      status, headers: { ...corsHeaders, "Content-Type": "application/json", "X-Request-ID": requestId },
    });
    if (request.method !== "POST") return respond({ error: "Use POST for scientific searches.", code: "METHOD_NOT_ALLOWED" }, 405);
    try {
      if (!await deps.authenticate(request)) return respond({ error: "Please sign in again to search.", code: "UNAUTHORIZED" }, 401);
      let body: unknown;
      try { body = await request.json(); }
      catch { return respond({ error: "The search request must contain valid JSON.", code: "INVALID_REQUEST" }, 400); }
      const parsed = BodySchema.safeParse(body);
      if (!parsed.success) return respond({ error: "Check the query and filters.", code: "INVALID_REQUEST", fields: parsed.error.flatten().fieldErrors }, 400);
      const input = parsed.data;
      const papers = await (deps.retrieve ?? fetchOpenAlex)(input, {
        ...deps.retrievalOptions, requestId, apiKey: deps.apiKey,
      });
      // Zero is genuine only after a successful, validated upstream retrieval.
      const enriched = papers.length ? await deps.enrich(papers, input.query, input.domain) : [];
      console.info(JSON.stringify({ event: "search_complete", request_id: requestId, result_count: enriched.length }));
      return respond({ papers: enriched });
    } catch (error) {
      const failure = error instanceof RetrievalError ? error : new RetrievalError("SEARCH_INTERNAL_ERROR", "The search could not be completed. Please try again.", 500);
      console.error(JSON.stringify({ event: "search_failed", request_id: requestId, code: failure.code, upstream_status: failure.upstreamStatus }));
      return respond({ error: failure.message, code: failure.code, upstream_status: failure.upstreamStatus }, failure.status);
    }
  };
}
