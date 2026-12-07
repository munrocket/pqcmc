import { fetchJsonWithRetry } from "../utils/rate-limit.mjs";
import { firstGithubUrl } from "../utils/github.mjs";

const CMC_LISTINGS = "https://pro-api.coinmarketcap.com/v1/cryptocurrency/listings/latest";
const CMC_QUOTES = "https://pro-api.coinmarketcap.com/v1/cryptocurrency/quotes/latest";
const CMC_INFO = "https://pro-api.coinmarketcap.com/v2/cryptocurrency/info";

/** Fetch CMC listings. `limit` defaults to 800 (caller usually passes 800 − nForced + 1). */
export async function fetchTop800FromCmc(apiKey, { limit = 800 } = {}) {
  if (!apiKey) {
    throw new Error("CMC_API_KEY is required");
  }
  const n = Math.min(5000, Math.max(1, Math.floor(Number(limit) || 800)));
  const url = new URL(CMC_LISTINGS);
  url.searchParams.set("start", "1");
  url.searchParams.set("limit", String(n));
  url.searchParams.set("convert", "USD");
  const body = await fetchJsonWithRetry(url, {
    headers: {
      Accept: "application/json",
      "X-CMC_PRO_API_KEY": apiKey,
    },
  });

  return (body.data || []).map((coin) => ({
    source: "top800",
    cmcId: coin.id,
    name: coin.name,
    symbol: coin.symbol,
    rank: coin.cmc_rank,
    cmcLogoUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${coin.id}.png`,
    marketCapUsd: marketCapFromCmcAsset(coin),
    priceUsd: priceFromCmcAsset(coin),
  }));
}

/** Spot USD price from a CMC asset/quote payload. */
export function priceFromCmcAsset(asset) {
  const p = asset?.quote?.USD?.price;
  if (p == null) return null;
  const n = Number(p);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export const PRICE_BASELINE_DATE = "2026-12-03";

function pickQuoteForCoin(coin, dataBySymbol, dataById) {
  if (coin.cmcId != null && dataById[String(coin.cmcId)]) {
    return dataById[String(coin.cmcId)];
  }
  const sym = String(coin.symbol || "").toUpperCase();
  let items = dataBySymbol[sym];
  if (!items) return null;
  if (!Array.isArray(items)) items = [items];
  const name = String(coin.name || "").toLowerCase();
  const exact = items.find((i) => String(i.name || "").toLowerCase() === name);
  if (exact) return exact;
  const fuzzy = items.find((i) => {
    const n = String(i.name || "").toLowerCase();
    return n.includes(name) || name.includes(n);
  });
  if (fuzzy) return fuzzy;
  return items.length === 1 ? items[0] : null;
}

/** True when market cap is missing, zero, or otherwise unusable (UI n/a / $0.00). */
export function isMissingMarketCap(value) {
  if (value == null) return true;
  const n = Number(value);
  return !Number.isFinite(n) || n <= 0;
}

/**
 * Prefer quote.USD.market_cap; else self_reported_market_cap (treat as real).
 */
export function marketCapFromCmcAsset(asset) {
  const verified = asset?.quote?.USD?.market_cap;
  if (!isMissingMarketCap(verified)) return Number(verified);
  const selfReported = asset?.self_reported_market_cap;
  if (!isMissingMarketCap(selfReported)) return Number(selfReported);
  return null;
}

/** Fill marketCapUsd from CMC quotes for coins still missing a usable cap. */
export async function fillMissingMarketCapsFromCmc(apiKey, coins) {
  if (!apiKey) return 0;
  const missing = coins.filter((c) => isMissingMarketCap(c.marketCapUsd));
  if (missing.length === 0) return 0;

  const ids = [
    ...new Set(missing.map((c) => c.cmcId).filter((id) => id != null)),
  ];
  const symbols = [
    ...new Set(
      missing
        .filter((c) => c.cmcId == null)
        .map((c) => String(c.symbol || "").toUpperCase())
        .filter(Boolean)
    ),
  ];

  const headers = {
    Accept: "application/json",
    "X-CMC_PRO_API_KEY": apiKey,
  };
  let dataById = {};
  let dataBySymbol = {};

  if (ids.length > 0) {
    const url = new URL(CMC_QUOTES);
    url.searchParams.set("id", ids.join(","));
    url.searchParams.set("convert", "USD");
    const body = await fetchJsonWithRetry(url, { headers });
    dataById = body.data || {};
  }
  if (symbols.length > 0) {
    const url = new URL(CMC_QUOTES);
    url.searchParams.set("symbol", symbols.join(","));
    url.searchParams.set("convert", "USD");
    const body = await fetchJsonWithRetry(url, { headers });
    dataBySymbol = body.data || {};
  }

  let filled = 0;
  for (const coin of missing) {
    const quote = pickQuoteForCoin(coin, dataBySymbol, dataById);
    const value = marketCapFromCmcAsset(quote);
    const price = priceFromCmcAsset(quote);
    if (price != null) coin.priceUsd = price;
    if (isMissingMarketCap(value)) continue;
    coin.marketCapUsd = value;
    if (coin.cmcId == null && quote.id != null) coin.cmcId = quote.id;
    if (!coin.cmcLogoUrl && quote.id != null) {
      coin.cmcLogoUrl = `https://s2.coinmarketcap.com/static/img/coins/64x64/${quote.id}.png`;
    }
    filled += 1;
  }
  console.log(
    `[cmc] quotes: filled=${filled} still_missing=${missing.length - filled}`
  );
  return filled;
}

function pickInfoForCoin(coin, dataById, dataBySymbol) {
  const id = coin.cmcId ?? (typeof coin.id === "number" ? coin.id : null);
  if (id != null && dataById[String(id)]) return dataById[String(id)];
  const sym = String(coin.symbol || "").toUpperCase();
  let items = dataBySymbol[sym];
  if (!items) return null;
  if (!Array.isArray(items)) items = [items];
  const name = String(coin.name || "").toLowerCase();
  const exact = items.find((i) => String(i.name || "").toLowerCase() === name);
  if (exact) return exact;
  const fuzzy = items.find((i) => {
    const n = String(i.name || "").toLowerCase();
    return n.includes(name) || name.includes(n);
  });
  if (fuzzy) return fuzzy;
  return items.length === 1 ? items[0] : null;
}

/**
 * Fill githubUrl from CMC metadata urls.source_code only (batched /info).
 * Mutates coin-like objects that have cmcId / symbol / githubUrl.
 */
export async function fillMissingGithubFromCmc(apiKey, coins) {
  if (!apiKey) return 0;
  const missing = coins.filter((c) => !c.githubUrl);
  if (missing.length === 0) return 0;

  const ids = [
    ...new Set(
      missing
        .map((c) => c.cmcId ?? (typeof c.id === "number" ? c.id : null))
        .filter((id) => id != null)
    ),
  ];
  const symbols = [
    ...new Set(
      missing
        .filter((c) => (c.cmcId ?? (typeof c.id === "number" ? c.id : null)) == null)
        .map((c) => String(c.symbol || "").toUpperCase())
        .filter(Boolean)
    ),
  ];

  if (ids.length === 0 && symbols.length === 0) {
    console.log("[cmc] github: nothing to look up");
    return 0;
  }

  const headers = {
    Accept: "application/json",
    "X-CMC_PRO_API_KEY": apiKey,
  };
  const dataById = {};
  const dataBySymbol = {};
  const chunkSize = 100;

  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const url = new URL(CMC_INFO);
    url.searchParams.set("id", chunk.join(","));
    url.searchParams.set("aux", "urls");
    const body = await fetchJsonWithRetry(url, { headers });
    Object.assign(dataById, body.data || {});
  }
  for (let i = 0; i < symbols.length; i += chunkSize) {
    const chunk = symbols.slice(i, i + chunkSize);
    const url = new URL(CMC_INFO);
    url.searchParams.set("symbol", chunk.join(","));
    url.searchParams.set("aux", "urls");
    const body = await fetchJsonWithRetry(url, { headers });
    Object.assign(dataBySymbol, body.data || {});
  }

  let filled = 0;
  for (const coin of missing) {
    const info = pickInfoForCoin(coin, dataById, dataBySymbol);
    const gh = firstGithubUrl(info?.urls?.source_code || []);
    if (!gh) continue;
    coin.githubUrl = gh;
    if (coin.cmcId == null && info?.id != null) coin.cmcId = info.id;
    filled += 1;
  }
  console.log(
    `[cmc] github: filled=${filled} still_missing=${missing.length - filled} (CMC only)`
  );
  return filled;
}
