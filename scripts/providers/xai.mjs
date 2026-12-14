import { fetchJsonWithRetry } from "../utils/rate-limit.mjs";

const XAI_API = "https://api.x.ai/v1/responses";

function extractJson(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("xAI response did not contain JSON object");
  }
  return JSON.parse(text.slice(start, end + 1));
}

function extractOutputText(body) {
  if (typeof body?.output_text === "string" && body.output_text) {
    return body.output_text;
  }
  const parts = [];
  for (const item of body?.output || []) {
    if (item?.type !== "message") continue;
    for (const content of item.content || []) {
      if (content?.type === "output_text" && content.text) {
        parts.push(content.text);
      }
    }
  }
  return parts.join("\n").trim();
}

function collectCitations(body) {
  const urls = [];
  if (Array.isArray(body?.citations)) {
    for (const url of body.citations) {
      if (typeof url === "string" && url) urls.push(url);
    }
  }
  for (const item of body?.output || []) {
    if (item?.type !== "message") continue;
    for (const content of item.content || []) {
      for (const ann of content?.annotations || []) {
        if (ann?.type === "url_citation" && ann.url) urls.push(ann.url);
      }
    }
  }
  return [...new Set(urls)];
}

function formatPreviousAnalysis(previous) {
  if (!previous || typeof previous !== "object") return "";
  const fields = ["signatures", "addresses", "transactions"];
  const hasAny = fields.some((f) => previous[f] && typeof previous[f] === "object");
  if (!hasAny) return "";

  const slim = {};
  for (const f of fields) {
    const v = previous[f];
    if (!v || typeof v !== "object") continue;
    slim[f] = {
      status: v.status === "yes" ? "yes" : "no",
      plannedDate: v.plannedDate || null,
      nore: v.nore || null,
      sources: Array.isArray(v.sources) ? v.sources.filter(Boolean).slice(0, 6) : [],
    };
  }
  const checkedAt = previous.lastCheckedAt || previous.signatures?.checkedAt || null;
  return `

Previous analysis${checkedAt ? ` (checkedAt ${checkedAt})` : ""} — treat as a starting point, not ground truth:
${JSON.stringify(slim, null, 2)}

When re-analyzing:
- Keep prior conclusions that still match current public evidence.
- Update status, plannedDate, nore, and sources when newer public information changes them.
- Prefer newer/primary sources over outdated ones; drop dead or superseded URLs.
- Do not invent changes; if nothing material changed, refine wording only as needed.
`.trimEnd();
}

export async function analyzeCoinWithXai(
  apiKey,
  coin,
  todayIso,
  { logExchange = false, previous = null } = {}
) {
  if (!apiKey) throw new Error("XAI_API_KEY is required");

  const previousBlock = formatPreviousAnalysis(previous);

  const prompt = `
You are evaluating blockchain post-quantum transition readiness for ${coin.name} (${coin.symbol}).
Return JSON only. No markdown.

Schema:
{
  "signatures": { "status": "yes" | "no", "plannedDate": "YYYY-MM-DD or null", "nore": "short reason", "sources": ["url1", "url2"] },
  "addresses": { "status": "yes" | "no", "plannedDate": "YYYY-MM-DD or null", "nore": "short reason", "sources": ["url1", "url2"] },
  "transactions": { "status": "yes" | "no", "plannedDate": "YYYY-MM-DD or null", "nore": "short reason", "sources": ["url1", "url2"] }
}

Rules:
- status "yes" = PQ crypto is already the default production path for that field (including from genesis).
- status "no" = production still depends on classical crypto for that field.
- Judge each field separately:
  - signatures: production schemes that authorize spends, accounts, or consensus/validator signatures relevant to this asset.
  - addresses: production address/account format built from PQ public keys or PQ-native IDs. Hashing a classical pubkey (P2PKH-style) is still "no".
  - transactions: production tx authorization/verification uses PQ signatures—not PQ only in TLS, bridging, or unrelated subsystems.
- Post-quantum examples: ML-DSA, SLH-DSA, LMS, XMSS, WOTS/WOTS+, Falcon/FN-DSA, and other NIST/hash-based/lattice signature schemes used for that field.
- Not post-quantum: secp256k1, RSA, ECDSA, EdDSA/Ed25519, Schnorr, BLS, and other classical EC/RSA auth. KEMs alone (ML-KEM, X25519, etc.) do not make any field "yes".
- If several algos are supported, the default production path must be PQ. Hybrid classical+PQ that still requires the PQ component to authorize counts as "yes"; opt-in PQ with classical default is "no".
- Tokens/smart contracts inherit the host chain's auth for these fields. An L2/rollup is judged on its own user-facing production auth, not only its settlement L1.
- Use recent public information and include source URLs for each field.
- If you find an announced migration date (and status is still no), set plannedDate; otherwise null.
- Keep nore concise and factual.
- Today is ${todayIso}.${previousBlock}
`.trim();

  const body = await fetchJsonWithRetry(
    XAI_API,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "grok-4.7",
        input: [{ role: "user", content: prompt }],
        temperature: 0.1,
        // Keep JSON clean; citations still available on body.citations / annotations.
        include: ["no_inline_citations"],
        tools: [{ type: "web_search" }],
      }),
    },
    1
  );

  const content = extractOutputText(body);
  const citations = collectCitations(body);
  if (!content) throw new Error("Missing xAI message content");
  let parsed;
  try {
    parsed = extractJson(content);
  } catch (err) {
    if (logExchange) {
      console.error(`[ai] parse failed ${coin.symbol}: ${err.message}`);
    }
    throw err;
  }
  const checkedAt = new Date().toISOString();
  const fallbackSources = citations;

  const shape = (v) => {
    const sources = Array.isArray(v?.sources) ? v.sources.filter(Boolean) : [];
    const merged = [...new Set([...sources, ...fallbackSources])].slice(0, 6);
    return {
      status: v?.status === "yes" ? "yes" : "no",
      plannedDate: v?.plannedDate || undefined,
      nore: v?.nore || "No clear public claim found.",
      checkedAt,
      sources: merged,
    };
  };

  const result = {
    signatures: shape(parsed.signatures),
    addresses: shape(parsed.addresses),
    transactions: shape(parsed.transactions),
    lastCheckedAt: checkedAt,
  };
  // --check / --force: print only the shaped result (stdout bypasses muted console.log).
  if (logExchange) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
  return result;
}
