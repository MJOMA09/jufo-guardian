// Retrieve OpenAlex works and AI-score relevance; no Crossref integration.
import { createClient } from "npm:@supabase/supabase-js@2";
import { createSearchHandler } from "./handler.ts";
import type { Paper } from "./retrieval.ts";

function heuristicScore(p: Paper, query: string, domain?: string): { score: number; reasons: string[] } {
  const q = query.toLowerCase();
  const keywords = q.split(/\s+/).filter(w => w.length > 2);
  const text = `${p.title} ${p.abstract}`.toLowerCase();
  const matches = keywords.filter(k => text.includes(k)).length;
  const keywordScore = keywords.length ? matches / keywords.length : 0;
  const currentYear = new Date().getFullYear();
  const recency = p.year ? Math.max(0, 1 - (currentYear - p.year) / 15) : 0;
  const domainMatch = domain ? p.concepts.some(c => c.toLowerCase().includes(domain.toLowerCase())) ? 1 : 0 : 0.5;
  const citationBoost = Math.min(1, Math.log10(p.citations + 1) / 3);
  const score = keywordScore * 0.5 + recency * 0.2 + domainMatch * 0.2 + citationBoost * 0.1;
  const reasons: string[] = [];
  if (matches > 0) reasons.push(`${matches}/${keywords.length} keywords matched`);
  if (p.year && p.year >= currentYear - 3) reasons.push("recent (≤3 yrs)");
  else if (p.year && p.year >= currentYear - 7) reasons.push("moderately recent");
  if (domain && domainMatch === 1) reasons.push(`domain match: ${domain}`);
  if (p.citations > 50) reasons.push(`${p.citations} citations`);
  return { score, reasons };
}

async function aiRelevance(papers: Paper[], query: string): Promise<Map<string, { score: number; reason: string }>> {
  const LOVABLE_API_KEY = Deno.env.get("LOVABLE_API_KEY");
  const result = new Map<string, { score: number; reason: string }>();
  if (!LOVABLE_API_KEY) return result;

  const slim = papers.slice(0, 25).map((p, i) => ({
    i,
    title: p.title,
    abstract: (p.abstract || "").slice(0, 400),
    year: p.year,
  }));

  try {
    const res = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${LOVABLE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "google/gemini-3-flash-preview",
        messages: [
          { role: "system", content: "You score paper relevance to a research query. Return concise scores." },
          { role: "user", content: `Query: "${query}"\n\nPapers:\n${JSON.stringify(slim)}\n\nFor each paper, score 0-100 and give a one-sentence reason.` },
        ],
        tools: [{
          type: "function",
          function: {
            name: "score_papers",
            description: "Score relevance of each paper",
            parameters: {
              type: "object",
              properties: {
                scores: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      i: { type: "number" },
                      score: { type: "number" },
                      reason: { type: "string" },
                    },
                    required: ["i", "score", "reason"],
                  },
                },
              },
              required: ["scores"],
            },
          },
        }],
        tool_choice: { type: "function", function: { name: "score_papers" } },
      }),
    });

    if (!res.ok) return result;
    const data = await res.json();
    const args = data.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments;
    if (!args) return result;
    const parsed = JSON.parse(args);
    for (const s of parsed.scores || []) {
      const p = papers[s.i];
      if (p) result.set(p.title, { score: s.score / 100, reason: s.reason });
    }
  } catch (e) {
    console.error("AI scoring error:", e);
  }
  return result;
}

export async function enrichPapers(papers: Paper[], query: string, domain?: string, score = aiRelevance) {
    let aiScores = new Map<string, { score: number; reason: string }>();
    try { aiScores = await score(papers, query); }
    catch { console.warn(JSON.stringify({ event: "ai_scoring_unavailable" })); }
    return papers.map(p => {
      const heur = heuristicScore(p, query, domain);
      const ai = aiScores.get(p.title);
      const finalScore = ai ? (ai.score * 0.7 + heur.score * 0.3) : heur.score;
      const relevance = finalScore >= 0.65 ? "High" : finalScore >= 0.4 ? "Medium" : "Low";
      const explanation = ai
        ? `${ai.reason} ${heur.reasons.length ? "Signals: " + heur.reasons.join("; ") + "." : ""}`
        : heur.reasons.length ? heur.reasons.join("; ") : "Limited signal match.";
      return { ...p, relevance, relevance_score: finalScore, explanation };
    }).sort((a, b) => b.relevance_score - a.relevance_score);
}

if (import.meta.main) Deno.serve(createSearchHandler({
  apiKey: Deno.env.get("OPENALEX_API_KEY"),
  authenticate: async (req) => {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return false;
    const client = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data, error } = await client.auth.getClaims(authHeader.slice(7));
    return !error && !!data?.claims?.sub;
  },
  enrich: enrichPapers,
}));
