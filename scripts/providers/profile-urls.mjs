import { fetchJsonWithRetry, sleep } from "../utils/rate-limit.mjs";
import { pickIdFromList, fetchCoingeckoCoinList } from "./coingecko.mjs";

const CMC_PRO_INFO = "https://pro-api.coinmarketcap.com/v2/cryptocurrency/info";
const CMC_DATA = "https://api.coinmarketcap.com/data-api/v3";
const CMC_PUBLIC_HEADERS = {
  Accept: "application/json",
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Referer: "https://coinmarketcap.com/",
};

function symKey(symbol) {
  return String(symbol || "").toLowerCase();
}

function needsFill(row) {
  return !row?.cmcSlug || !row?.coingeckoId;
}

/** Public CMC listing pages → symbol/name index for slug lookup. */
async function fetchCmcListingIndex({ pages = 12, limit = 100 } = {}) {
  const bySymbol = new Map();
  for (let page = 0; page < pages; page += 1) {
    const start = page * limit + 1;
    const url = new URL(`${CMC_DATA}/cryptocurrency/listing`);
    url.searchParams.set("start", String(start));
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("sortBy", "market_cap");
    url.searchParams.set("sortType", "desc");
    url.searchParams.set("convert", "USD");
    url.searchParams.set("cryptoType", "all");
    url.searchParams.set("tagType", "all");
    if (page > 0) await sleep(200);
    const body = await fetchJsonWithRetry(url, { headers: CMC_PUBLIC_HEADERS });
    const list = body?.data?.cryptoCurrencyList || [];
    if (!list.length) break;
    for (const coin of list) {
      const slug = coin?.slug ? String(coin.slug) : null;
      const symbol = symKey(coin?.symbol);
      const name = String(coin?.name || "").toLowerCase();
      if (!slug || !symbol) continue;
      const arr = bySymbol.get(symbol) || [];
      arr.push({ slug, symbol, name });
      bySymbol.set(symbol, arr);
    }
    if (list.length < limit) break;
  }
  return { bySymbol };
}

function pickListingSlug(row, bySymbol) {
  const symbol = symKey(row?.symbol);
  const name = String(row?.name || "").toLowerCase();
  const hits = bySymbol.get(symbol) || [];
  if (!hits.length) return null;
  if (name) {
    const exact = hits.find((h) => h.name === name);
    if (exact) return exact.slug;
    const fuzzy = hits.find(
      (h) => h.name.includes(name) || name.includes(h.name)
    );
    if (fuzzy) return fuzzy.slug;
  }
  return hits.length === 1 ? hits[0].slug : null;
}

/** Pro /info by symbol batch — Map(symbolLower → [{slug,name}]). */
async function fetchCmcSlugHitsBySymbolPro(apiKey, symbols) {
  const out = new Map();
  if (!apiKey || !symbols.length) return out;
  const headers = {
    Accept: "application/json",
    "X-CMC_PRO_API_KEY": apiKey,
  };
  const chunkSize = 100;
  for (let i = 0; i < symbols.length; i += chunkSize) {
    const chunk = symbols.slice(i, i + chunkSize);
    const url = new URL(CMC_PRO_INFO);
    url.searchParams.set("symbol", chunk.join(","));
    const body = await fetchJsonWithRetry(url, { headers });
    for (const [sym, infos] of Object.entries(body?.data || {})) {
      const list = Array.isArray(infos) ? infos : infos ? [infos] : [];
      const hits = list
        .filter((info) => info?.slug)
        .map((info) => ({
          slug: String(info.slug),
          name: String(info.name || "").toLowerCase(),
        }));
      if (hits.length) out.set(String(sym).toLowerCase(), hits);
    }
    if (i + chunkSize < symbols.length) await sleep(200);
  }
  return out;
}

function pickProSlug(row, bySymbol) {
  const hits = bySymbol.get(symKey(row?.symbol)) || [];
  if (!hits.length) return null;
  const name = String(row?.name || "").toLowerCase();
  if (name) {
    const exact = hits.find((h) => h.name === name);
    if (exact) return exact.slug;
    const fuzzy = hits.find(
      (h) => h.name.includes(name) || name.includes(h.name)
    );
    if (fuzzy) return fuzzy.slug;
  }
  return hits.length === 1 ? hits[0].slug : null;
}

/**
 * Fill missing cmcSlug / coingeckoId on coin rows (by ticker + full name).
 * Mutates rows in place; does not touch already-set fields.
 */
export async function ensureProfileUrls(
  rows,
  {
    forcedBySymbol = null,
    onlySymbols = null,
    apiKey = process.env.CMC_API_KEY || null,
  } = {}
) {
  const targets = (rows || []).filter((row) => {
    const key = symKey(row?.symbol);
    if (!key) return false;
    if (onlySymbols && !onlySymbols.has(key)) return false;
    const forced = forcedBySymbol?.get(key);
    if (forced?.coingeckoId && !row.coingeckoId) {
      row.coingeckoId = String(forced.coingeckoId);
    }
    return needsFill(row);
  });

  if (targets.length === 0) {
    console.log("[profile] nothing to resolve");
    return rows;
  }

  console.log(`[profile] resolving ${targets.length} coins (name/ticker)`);

  const missingSlug = targets.filter((r) => !r.cmcSlug);
  let proBySymbol = new Map();
  if (apiKey && missingSlug.length) {
    const symbols = [
      ...new Set(missingSlug.map((r) => String(r.symbol || "").toUpperCase()).filter(Boolean)),
    ];
    console.log(`[profile] CMC Pro /info for ${symbols.length} symbols`);
    proBySymbol = await fetchCmcSlugHitsBySymbolPro(apiKey, symbols);
  }

  let listing = null;
  const stillNeedSlug = missingSlug.filter((r) => !pickProSlug(r, proBySymbol));
  if (stillNeedSlug.length) {
    console.log("[profile] fetching public CMC listing index");
    listing = await fetchCmcListingIndex();
  }

  let slugFilled = 0;
  let slugMiss = 0;
  for (const row of missingSlug) {
    let slug = pickProSlug(row, proBySymbol);
    if (!slug && listing) slug = pickListingSlug(row, listing.bySymbol);
    if (slug) {
      row.cmcSlug = slug;
      slugFilled += 1;
    } else {
      slugMiss += 1;
    }
  }
  console.log(`[profile] CMC slugs filled=${slugFilled} missed=${slugMiss}`);

  const missingCg = targets.filter((r) => !r.coingeckoId);
  if (missingCg.length) {
    let list = [];
    try {
      list = await fetchCoingeckoCoinList();
      console.log(`[profile] CoinGecko list=${list.length}`);
    } catch (err) {
      console.warn(`[profile] CoinGecko list failed: ${err.message}`);
    }
    let cgFilled = 0;
    for (const row of missingCg) {
      const key = symKey(row.symbol);
      const forced = forcedBySymbol?.get(key);
      const id =
        (forced?.coingeckoId && String(forced.coingeckoId)) ||
        (list.length ? pickIdFromList(row, list) : null);
      if (!id) continue;
      row.coingeckoId = id;
      cgFilled += 1;
    }
    console.log(
      `[profile] CoinGecko ids filled=${cgFilled} missed=${missingCg.length - cgFilled}`
    );
  }

  return rows;
}
