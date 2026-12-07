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

/** CMC verified quote market cap only. */
export function verifiedMarketCapFromCmcAsset(asset) {
  const verified = asset?.quote?.USD?.market_cap;
  if (!isMissingMarketCap(verified)) return Number(verified);
  return null;
}

/** CMC self-reported / unverified market cap. */
export function unverifiedMarketCapFromCmcAsset(asset) {
  const selfReported = asset?.self_reported_market_cap;
  if (!isMissingMarketCap(selfReported)) return Number(selfReported);
  return null;
}

/**
 * Prefer quote.USD.market_cap; else self_reported_market_cap.
 */
export function marketCapFromCmcAsset(asset) {
  return (
    verifiedMarketCapFromCmcAsset(asset) ??
    unverifiedMarketCapFromCmcAsset(asset)
  );
}

/**
 * Fill marketCapUsd from CMC quotes.
 * Order per coin: verified mcap → unverified mcap. Also sets priceUsd / cmcLogoUrl when present.
 * @param {{ onlyMissing?: boolean }} [opts] when true, skip coins that already have a mcap
 */
export async function fillMarketCapsFromCmc(
  apiKey,
  coins,
  { onlyMissing = false } = {}
) {
  if (!apiKey) return { verified: 0, unverified: 0 };
  const targets = onlyMissing
    ? coins.filter((c) => isMissingMarketCap(c.marketCapUsd))
    : coins;
  if (targets.length === 0) return { verified: 0, unverified: 0 };

  const ids = [
    ...new Set(targets.map((c) => c.cmcId).filter((id) => id != null)),
  ];
  const symbols = [
    ...new Set(
      targets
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

  let verified = 0;
  let unverified = 0;
  for (const coin of targets) {
    const quote = pickQuoteForCoin(coin, dataBySymbol, dataById);
    if (!quote) continue;
    const price = priceFromCmcAsset(quote);
    if (price != null) coin.priceUsd = price;
    if (coin.cmcId == null && quote.id != null) coin.cmcId = quote.id;
    if (!coin.cmcLogoUrl && quote.id != null) {
      coin.cmcLogoUrl = `https://s2.coinmarketcap.com/static/img/coins/64x64/${quote.id}.png`;
    }

    const v = verifiedMarketCapFromCmcAsset(quote);
    if (v != null) {
      coin.marketCapUsd = v;
      coin.marketCapSource = "cmc";
      verified += 1;
      continue;
    }
    const u = unverifiedMarketCapFromCmcAsset(quote);
    if (u != null) {
      coin.marketCapUsd = u;
      coin.marketCapSource = "cmc-unverified";
      unverified += 1;
    }
  }
  console.log(
    `[cmc] quotes: verified=${verified} unverified=${unverified} ` +
      `still_missing=${targets.filter((c) => isMissingMarketCap(c.marketCapUsd)).length}`
  );
  return { verified, unverified };
}

/** @deprecated use fillMarketCapsFromCmc */
export async function fillMissingMarketCapsFromCmc(apiKey, coins) {
  const r = await fillMarketCapsFromCmc(apiKey, coins, { onlyMissing: true });
  return r.verified + r.unverified;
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

async function fetchCmcInfoBySymbols(apiKey, symbols, aux = "urls") {
  const dataBySymbol = {};
  if (!apiKey || !symbols.length) return dataBySymbol;
  const headers = {
    Accept: "application/json",
    "X-CMC_PRO_API_KEY": apiKey,
  };
  const chunkSize = 100;
  for (let i = 0; i < symbols.length; i += chunkSize) {
    const chunk = symbols.slice(i, i + chunkSize);
    const url = new URL(CMC_INFO);
    url.searchParams.set("symbol", chunk.join(","));
    url.searchParams.set("aux", aux);
    const body = await fetchJsonWithRetry(url, { headers });
    Object.assign(dataBySymbol, body.data || {});
  }
  return dataBySymbol;
}

/**
 * Fill githubUrl from CMC metadata urls.source_code only (batched /info).
 * Never overwrites an existing githubUrl.
 */
export async function fillMissingGithubFromCmc(apiKey, coins) {
  if (!apiKey) return 0;
  // Skip coins already looked up (incl. CoinGecko "no repo").
  const missing = coins.filter((c) => !c.githubUrl && !c.githubCheckedAt);
  if (missing.length === 0) return 0;

  const symbols = [
    ...new Set(
      missing.map((c) => String(c.symbol || "").toUpperCase()).filter(Boolean)
    ),
  ];
  if (symbols.length === 0) {
    console.log("[cmc] github: nothing to look up");
    return 0;
  }

  const dataBySymbol = await fetchCmcInfoBySymbols(apiKey, symbols, "urls");
  let filled = 0;
  for (const coin of missing) {
    if (coin.githubUrl) continue;
    const info = pickInfoForCoin(coin, {}, dataBySymbol);
    const gh = firstGithubUrl(info?.urls?.source_code || []);
    if (!gh) continue;
    coin.githubUrl = gh;
    if (coin.cmcId == null && info?.id != null) coin.cmcId = info.id;
    if (!coin.cmcLogoUrl && info?.logo) coin.cmcLogoUrl = String(info.logo);
    filled += 1;
  }
  console.log(
    `[cmc] github: filled=${filled} still_missing=${missing.filter((c) => !c.githubUrl).length}`
  );
  return filled;
}

/**
 * Set cmcLogoUrl from CMC /info for coins that still lack one.
 * Never overwrites an existing cmcLogoUrl.
 */
export async function fillMissingLogoUrlsFromCmc(apiKey, coins) {
  if (!apiKey) return 0;
  const missing = coins.filter((c) => !c.cmcLogoUrl);
  if (missing.length === 0) return 0;
  const symbols = [
    ...new Set(
      missing.map((c) => String(c.symbol || "").toUpperCase()).filter(Boolean)
    ),
  ];
  // /info always includes logo; urls aux is harmless and reusable with github path.
  const dataBySymbol = await fetchCmcInfoBySymbols(apiKey, symbols, "urls");
  let filled = 0;
  for (const coin of missing) {
    if (coin.cmcLogoUrl) continue;
    const info = pickInfoForCoin(coin, {}, dataBySymbol);
    if (!info?.logo) continue;
    coin.cmcLogoUrl = String(info.logo);
    if (coin.cmcId == null && info?.id != null) coin.cmcId = info.id;
    filled += 1;
  }
  console.log(`[cmc] logo urls: filled=${filled}`);
  return filled;
}
