import { fetchJsonWithRetry, sleep } from "../utils/rate-limit.mjs";
import { firstGithubUrl } from "../utils/github.mjs";
import { PRICE_BASELINE_DATE } from "./cmc.mjs";

const CG_BASE = "https://api.coingecko.com/api/v3";
const HEADERS = { Accept: "application/json" };
// Keyless ~5–10/min; be conservative after CMC already covered most coins.
const DETAIL_GAP_MS = 20000;
const MARKETS_GAP_MS = 15000;
const CHART_GAP_MS = 20000;

const STABLE_USD = new Set([
  "USDT",
  "USDC",
  "USD1",
  "USDS",
  "USDE",
  "FDUSD",
  "TUSD",
  "USDD",
  "GUSD",
  "USDP",
  "PYUSD",
  "DAI",
  "FRAX",
  "LUSD",
  "GHO",
  "EURC",
  "USDG",
  "USDY",
  "OUSD",
  "USD0",
  "USDAI",
  "USDGO",
]);

export async function fetchCoingeckoCoinList() {
  console.log("[coingecko] fetching coins/list to resolve ids");
  const url = new URL(`${CG_BASE}/coins/list`);
  return fetchJsonWithRetry(url, { headers: HEADERS });
}

/** Resolve CoinGecko id from coins/list by exact ticker and/or full name. */
export function pickIdFromList(coin, list) {
  const symbol = String(coin.symbol || "").toLowerCase();
  const name = String(coin.name || "").toLowerCase();
  if (!symbol && !name) return null;

  const bySymbol = symbol
    ? list.filter((c) => String(c.symbol || "").toLowerCase() === symbol)
    : [];
  const byName = name
    ? list.filter((c) => String(c.name || "").toLowerCase() === name)
    : [];

  // Best: exact ticker + exact full name
  const exactBoth = bySymbol.find(
    (c) => String(c.name || "").toLowerCase() === name
  );
  if (exactBoth) return exactBoth.id;

  // Exact full name (unique, or prefer matching ticker)
  if (byName.length === 1) return byName[0].id;
  if (byName.length > 1) {
    const withSymbol = byName.find(
      (c) => String(c.symbol || "").toLowerCase() === symbol
    );
    if (withSymbol) return withSymbol.id;
  }

  // Exact ticker + fuzzy name, else first ticker hit
  if (bySymbol.length) {
    const fuzzy = name
      ? bySymbol.find((c) => {
          const n = String(c.name || "").toLowerCase();
          return n.includes(name) || name.includes(n);
        })
      : null;
    return (fuzzy || bySymbol[0]).id;
  }

  // No ticker hit: fuzzy full-name match across the list
  if (name) {
    const fuzzyName = list.filter((c) => {
      const n = String(c.name || "").toLowerCase();
      return n.includes(name) || name.includes(n);
    });
    if (fuzzyName.length === 1) return fuzzyName[0].id;
    if (fuzzyName.length > 1) {
      const withSymbol = fuzzyName.find(
        (c) => String(c.symbol || "").toLowerCase() === symbol
      );
      if (withSymbol) return withSymbol.id;
      // Prefer shorter / closer name length as a weak tie-break
      fuzzyName.sort(
        (a, b) =>
          Math.abs(String(a.name).length - name.length) -
          Math.abs(String(b.name).length - name.length)
      );
      return fuzzyName[0].id;
    }
  }

  return null;
}

const MARKETS_CHUNK = 100;

async function ensureCoingeckoIds(coins) {
  const need = coins.filter((c) => !c.coingeckoId);
  if (need.length === 0) return;
  let list = null;
  try {
    list = await fetchCoingeckoCoinList();
    console.log(`[coingecko] coins/list: ${list.length} ids`);
  } catch (err) {
    console.warn(`[coingecko] coins/list failed: ${err.message}`);
    return;
  }
  for (const coin of need) {
    if (coin.coingeckoId) continue;
    const id = pickIdFromList(coin, list);
    if (id) coin.coingeckoId = id;
  }
}

/**
 * Batch /coins/markets for market_cap + image. Mutates coins in place.
 * Only fills missing marketCapUsd / coingeckoImageUrl; never overwrites existing.
 */
export async function fillMissingMarketCapsAndImagesFromCoingecko(coins) {
  const targets = coins.filter(
    (c) =>
      c.coingeckoId &&
      (c.marketCapUsd == null ||
        !(Number(c.marketCapUsd) > 0) ||
        !c.coingeckoImageUrl)
  );
  // Resolve ids for coins that still need mcap but lack coingeckoId.
  const needId = coins.filter(
    (c) =>
      !c.coingeckoId &&
      (c.marketCapUsd == null || !(Number(c.marketCapUsd) > 0) || !c.coingeckoImageUrl)
  );
  if (needId.length) await ensureCoingeckoIds(needId);

  const withId = coins.filter(
    (c) =>
      c.coingeckoId &&
      (c.marketCapUsd == null ||
        !(Number(c.marketCapUsd) > 0) ||
        !c.coingeckoImageUrl)
  );
  if (withId.length === 0) {
    console.log("[coingecko] markets: nothing to fill");
    return { marketCaps: 0, images: 0 };
  }

  const byId = new Map(withId.map((c) => [String(c.coingeckoId), c]));
  const ids = [...byId.keys()];
  let marketCaps = 0;
  let images = 0;

  for (let i = 0; i < ids.length; i += MARKETS_CHUNK) {
    if (i > 0) await sleep(MARKETS_GAP_MS);
    const chunk = ids.slice(i, i + MARKETS_CHUNK);
    const url = new URL(`${CG_BASE}/coins/markets`);
    url.searchParams.set("vs_currency", "usd");
    url.searchParams.set("ids", chunk.join(","));
    url.searchParams.set("per_page", String(chunk.length));
    url.searchParams.set("page", "1");
    url.searchParams.set("sparkline", "false");
    console.log(
      `[coingecko] markets ${i / MARKETS_CHUNK + 1}: ${chunk.length} ids`
    );
    try {
      const list = await fetchJsonWithRetry(url, { headers: HEADERS }, 2);
      for (const item of list || []) {
        const coin = byId.get(String(item?.id || ""));
        if (!coin) continue;
        const mc = Number(item?.market_cap);
        if (!(Number(coin.marketCapUsd) > 0) && Number.isFinite(mc) && mc > 0) {
          coin.marketCapUsd = mc;
          coin.marketCapSource = "coingecko";
          marketCaps += 1;
        }
        const img = item?.image ? String(item.image) : null;
        if (!coin.coingeckoImageUrl && img) {
          coin.coingeckoImageUrl = img;
          images += 1;
        }
        const price = Number(item?.current_price);
        if (
          (coin.priceUsd == null || !(Number(coin.priceUsd) > 0)) &&
          Number.isFinite(price) &&
          price > 0
        ) {
          coin.priceUsd = price;
        }
      }
    } catch (err) {
      console.warn(`[coingecko] markets failed: ${err.message}`);
      break;
    }
  }
  console.log(
    `[coingecko] markets: mcaps=${marketCaps} images=${images}`
  );
  return { marketCaps, images };
}

/** Fill missing marketCapUsd only (wrapper). */
export async function fillMissingMarketCapsFromCoingecko(coins) {
  const r = await fillMissingMarketCapsAndImagesFromCoingecko(coins);
  return r.marketCaps;
}

function todayUtcDate() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * For coins still missing githubUrl after CMC: pull links.repos_url.github
 * from CoinGecko coin detail. Slow + stops after repeated 429s.
 * Never overwrites an existing githubUrl.
 * Skips coins with githubCheckedAt (already looked up once — including "no repo").
 * Sets githubCheckedAt after each completed lookup so later runs do not retry.
 */
export async function fillMissingGithubFromCoingecko(
  coins,
  { onChecked = null } = {}
) {
  const missing = coins.filter((c) => !c.githubUrl && !c.githubCheckedAt);
  if (missing.length === 0) return 0;

  await ensureCoingeckoIds(missing);

  const toFetch = missing.filter(
    (c) => c.coingeckoId && !c.githubUrl && !c.githubCheckedAt
  );
  if (toFetch.length === 0) {
    console.log("[coingecko] github: no ids to fetch");
    return 0;
  }

  const total = toFetch.length;
  const etaMin = Math.ceil(((total - 1) * DETAIL_GAP_MS) / 60000);
  console.log(
    `[coingecko] github: fetching details for ${total} coins (~${etaMin}m at ${DETAIL_GAP_MS / 1000}s gap)`
  );
  let filled = 0;
  let missed = 0;
  let consecutive429 = 0;
  for (let i = 0; i < toFetch.length; i += 1) {
    const coin = toFetch[i];
    const n = `${i + 1}/${total}`;
    if (i > 0) {
      console.log(`[coingecko] github ${n} waiting ${DETAIL_GAP_MS / 1000}s…`);
      await sleep(DETAIL_GAP_MS);
    }
    const url = new URL(`${CG_BASE}/coins/${encodeURIComponent(coin.coingeckoId)}`);
    url.searchParams.set("localization", "false");
    url.searchParams.set("tickers", "false");
    url.searchParams.set("market_data", "false");
    url.searchParams.set("community_data", "false");
    url.searchParams.set("developer_data", "false");
    url.searchParams.set("sparkline", "false");
    console.log(`[coingecko] github ${n} ${coin.symbol} (${coin.coingeckoId})…`);
    try {
      const body = await fetchJsonWithRetry(url, { headers: HEADERS }, 2);
      consecutive429 = 0;
      const gh = firstGithubUrl(body?.links?.repos_url?.github || []);
      // Mark checked whether found or not — never burn another 20s on this coin.
      coin.githubCheckedAt = todayUtcDate();
      if (!gh) {
        missed += 1;
        console.log(`[coingecko] github ${n} ${coin.symbol} no repo`);
        if (onChecked) await onChecked(coin);
        continue;
      }
      coin.githubUrl = gh;
      filled += 1;
      console.log(`[coingecko] github ${n} ${coin.symbol} ok → ${gh}`);
      if (onChecked) await onChecked(coin);
    } catch (err) {
      const msg = String(err.message || err);
      console.warn(`[coingecko] github ${n} ${coin.symbol} failed: ${msg}`);
      if (/HTTP 429/.test(msg)) {
        consecutive429 += 1;
        if (consecutive429 >= 3) {
          console.warn(
            `[coingecko] github: stopping after ${consecutive429} consecutive 429s (${filled} filled)`
          );
          break;
        }
        console.log("[coingecko] github: cooling down 60s after 429…");
        await sleep(60000);
      }
      // Do not set githubCheckedAt on failure — retry next run.
    }
  }
  console.log(
    `[coingecko] github: done filled=${filled} no_repo=${missed} of ${total}`
  );
  return filled;
}

function dayStartSec(date) {
  return Math.floor(Date.parse(`${date}T00:00:00.000Z`) / 1000);
}

/** Linear interpolate at unix seconds from [[ms, price], ...] CG chart points. */
function interpolateCgAt(prices, targetSec) {
  if (!Array.isArray(prices) || prices.length === 0) return null;
  const series = prices
    .map((row) => ({
      ts: Math.floor(Number(row?.[0]) / 1000),
      price: Number(row?.[1]),
    }))
    .filter((p) => Number.isFinite(p.ts) && Number.isFinite(p.price) && p.price > 0)
    .sort((a, b) => a.ts - b.ts);
  if (!series.length) return null;

  const target = targetSec;
  let lo = null;
  let hi = null;
  for (const p of series) {
    if (p.ts === target) return p.price;
    if (p.ts < target) lo = p;
    if (p.ts > target && !hi) hi = p;
  }
  if (lo && hi && lo.ts !== hi.ts) {
    const w = (target - lo.ts) / (hi.ts - lo.ts);
    return lo.price + (hi.price - lo.price) * w;
  }
  if (lo && !hi) return lo.price;
  if (!lo && hi) return hi.price;
  return null;
}

/**
 * Fill missing priceBaselineUsd from CoinGecko market_chart/range.
 * Prefer existing baselines (never overwrites). Same 00:00 UTC lerp as CMC.
 */
export async function fillBaselinePricesFromCoingecko(
  coins,
  { date = PRICE_BASELINE_DATE, gapMs = CHART_GAP_MS } = {}
) {
  let filled = 0;
  let skipped = 0;
  let failed = 0;

  for (const coin of coins) {
    const sym = String(coin.symbol || "").toUpperCase();
    if (Number(coin.priceBaselineUsd) > 0) continue;
    if (STABLE_USD.has(sym)) {
      coin.priceBaselineUsd = 1;
      coin.priceBaselineDate = date;
      filled += 1;
    }
  }

  const todo = coins.filter(
    (c) =>
      !(Number(c.priceBaselineUsd) > 0) &&
      !STABLE_USD.has(String(c.symbol || "").toUpperCase())
  );
  if (todo.length === 0) {
    console.log(`[coingecko] baseline ${date}: nothing to fill`);
    return filled;
  }

  await ensureCoingeckoIds(todo);
  const withId = todo.filter((c) => c.coingeckoId);
  console.log(
    `[coingecko] baseline ${date}: ${withId.length}/${todo.length} coins with id`
  );

  const dayStart = dayStartSec(date);
  const from = dayStart - 2 * 86400;
  const to = dayStart + 2 * 86400;

  for (let i = 0; i < withId.length; i += 1) {
    const coin = withId[i];
    if (Number(coin.priceBaselineUsd) > 0) continue;
    const sym = String(coin.symbol || "").toUpperCase();
    if (i > 0) {
      console.log(
        `[coingecko] baseline ${i + 1}/${withId.length} waiting ${gapMs / 1000}s…`
      );
      await sleep(gapMs);
    }
    const url = new URL(
      `${CG_BASE}/coins/${encodeURIComponent(coin.coingeckoId)}/market_chart/range`
    );
    url.searchParams.set("vs_currency", "usd");
    url.searchParams.set("from", String(from));
    url.searchParams.set("to", String(to));
    console.log(
      `[coingecko] baseline ${i + 1}/${withId.length} ${sym} (${coin.coingeckoId})…`
    );
    try {
      const body = await fetchJsonWithRetry(url, { headers: HEADERS }, 2);
      const price = interpolateCgAt(body?.prices, dayStart);
      if (price == null || !(price > 0)) {
        skipped += 1;
        console.log(`[coingecko] baseline ${sym} no sample`);
        continue;
      }
      coin.priceBaselineUsd = price;
      coin.priceBaselineDate = date;
      filled += 1;
      console.log(`[coingecko] baseline ${sym}=${price}`);
    } catch (err) {
      failed += 1;
      console.warn(`[coingecko] baseline ${sym} failed: ${err.message}`);
      if (/HTTP 429/.test(String(err.message || err))) {
        console.log("[coingecko] baseline: cooling down 60s after 429…");
        await sleep(60000);
      }
    }
  }

  console.log(
    `[coingecko] baseline ${date}: filled=${filled} skipped=${skipped} failed=${failed}`
  );
  return filled;
}
