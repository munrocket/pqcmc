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

export async function analyzeCoinWithXai(apiKey, coin, todayIso, { logExchange = false } = {}) {
  if (!apiKey) throw new Error("XAI_API_KEY is required");

  const prompt = `
You are evaluating blockchain post-quantum transition readiness for ${coin.name} (${coin.symbol}).
Return JSON only. No markdown.

Schema:
{
  "signatures": { "status": "yes-from-genesis" | "yes" | "no", "plannedDate": "YYYY-MM-DD or null", "nore": "short reason", "sources": ["url1", "url2"] },
  "addresses": { "status": "yes-from-genesis" | "yes" | "no", "plannedDate": "YYYY-MM-DD or null", "nore": "short reason", "sources": ["url1", "url2"] },
  "transactions": { "status": "yes-from-genesis" | "yes" | "no", "plannedDate": "YYYY-MM-DD or null", "nore": "short reason", "sources": ["url1", "url2"] }
}

Rules:
- Use recent public information and include source URLs for each field.
- If you find an announced migration date, set plannedDate.
- Consider post-quantum algos ML-KEM, ML-DSA, SLH-DSA, LMS, XMSS etc.
- Consider not post-quantum algos Secp256k1, SHA, RSA, ECDSA, Ed25519, X25519, AES, ChaCha20 etc.
- status yes means already post-quantum algos in production. For smart-contract/PQ-L2 on PQ underlying blockchain. If blockchain supports several algorithms, PQ algo should be by defalut.
- status no means not post-quantum yet. Smart-contract/L2 on vulnerable blockchain.
- Keep nore concise and factual.
- Today is ${todayIso}.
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
