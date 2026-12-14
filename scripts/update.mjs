import path from "node:path";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { readJson, writeJson, fileExists } from "./utils/io.mjs";
import {
  fetchTop800FromCmc,
  fillMarketCapsFromCmc,
  fillMissingGithubFromCmc,
  fillMissingLogoUrlsFromCmc,
  PRICE_BASELINE_DATE,
  isMissingMarketCap,
} from "./providers/cmc.mjs";
import {
  fillMissingGithubFromCoingecko,
  fillMissingMarketCapsAndImagesFromCoingecko,
  fillBaselinePricesFromCoingecko,
} from "./providers/coingecko.mjs";
import {
  appendMissingExchanges,
  fillMissingCoinMarkets,
  fillBaselinePricesFromCmcChart,
} from "./providers/cmc-web.mjs";
import { ensureProfileUrls } from "./providers/profile-urls.mjs";
import { analyzeCoinWithXai } from "./providers/xai.mjs";
import {
  faviconNeedsMonthlyRefresh,
  writeFaviconAssets,
} from "./providers/favicon.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, "..");

async function loadDotEnv() {
  const envPath = path.join(root, ".env");
  if (!(await fileExists(envPath))) return;
  const text = await readFile(envPath, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] == null || process.env[key] === "") {
      process.env[key] = value;
    }
  }
}

function isFatalAiAuthError(err) {
  const msg = String(err?.message || err);
  return /Incorrect API key|No credentials|unauthenticated|401|403/i.test(msg);
}

const DATA_DIR = path.join(root, "data");
const LOGO_DIR = path.join(root, "assets", "logos", "coins");
const DEFAULT_CONCURRENCY = 1;

const paths = {
  coins: path.join(DATA_DIR, "coins.json"),
  ai: path.join(DATA_DIR, "ai.json"),
  markets: path.join(DATA_DIR, "markets.json"),
  sources: path.join(DATA_DIR, "sources.json"),
  forced: path.join(DATA_DIR, "coins-forced.json"),
  exchanges: path.join(DATA_DIR, "exchanges.json"),
  stats: path.join(DATA_DIR, "stats.json"),
};

/**
 * AI only runs for forced coins and CMC rank ≤ 200.
 * First appearance / top-800 churn below that → no AI until they hit top 200.
 *
 * Refresh TTL once eligible:
 *   forced           → 30 days
 *   rank ≤ 50        → 7 days
 *   rank ≤ 200       → 30 days
 */
function isAiRankEligible(coin) {
  if (coin.source === "forced") return true;
  const rank = Number(coin.rank);
  return Number.isFinite(rank) && rank > 0 && rank <= 200;
}

function ttlDays(coin) {
  if (coin.source === "forced") return 30;
  const rank = Number(coin.rank);
  if (!Number.isFinite(rank) || rank <= 0) return Infinity;
  if (rank <= 50) return 7;
  if (rank <= 200) return 30;
  return Infinity;
}

function normalizeDate(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

function nearPlannedDate(coinStatuses) {
  const statuses = [coinStatuses?.signatures, coinStatuses?.addresses, coinStatuses?.transactions];
  const now = Date.now();
  return statuses.some((s) => {
    if (!s || s.status !== "no" || !s.plannedDate) return false;
    const d = normalizeDate(s.plannedDate);
    if (!d) return false;
    const diffDays = (d.getTime() - now) / (1000 * 60 * 60 * 24);
    return diffDays >= 0 && diffDays <= 60;
  });
}

function isStale(lastCheckedAt, days) {
  if (!lastCheckedAt) return true;
  if (!Number.isFinite(days) || days === Infinity) return false;
  const checked = new Date(lastCheckedAt);
  if (Number.isNaN(checked.getTime())) return true;
  const diffMs = Date.now() - checked.getTime();
  return diffMs > days * 24 * 60 * 60 * 1000;
}

function mergeCoins(top800, forcedCoins) {
  const merged = [...top800];
  const seen = new Set(top800.map((c) => c.symbol.toLowerCase()));
  for (const extra of forcedCoins) {
    const key = extra.symbol.toLowerCase();
    if (seen.has(key)) continue;
    merged.push({
      source: "forced",
      rank: null,
      cmcId: null,
      symbol: extra.symbol,
      name: extra.name,
      cmcLogoUrl: null,
    });
  }
  return merged;
}

async function downloadLogo(url, outPath) {
  if (!url) return false;
  if (await fileExists(outPath)) return true;
  try {
    const res = await fetch(url);
    if (!res.ok) return false;
    await mkdir(path.dirname(outPath), { recursive: true });
    const buf = Buffer.from(await res.arrayBuffer());
    await writeFile(outPath, buf);
    return true;
  } catch {
    return false;
  }
}

function logoPathFor(symbol) {
  return path.join(LOGO_DIR, `${String(symbol || "").toLowerCase()}.png`);
}

function defaultStatus() {
  return {
    status: "no",
    nore: "No AI check yet.",
    checkedAt: null,
    sources: [],
  };
}

/** Lean field: "yes" | "no" | "YYYY-MM-DD" (planned). */
function statusLean(statusObj) {
  if (typeof statusObj === "string") {
    if (statusObj === "yes") return "yes";
    if (/^\d{4}-\d{2}-\d{2}/.test(statusObj)) return statusObj.slice(0, 10);
    return "no";
  }
  if (statusObj?.status === "yes") return "yes";
  if (statusObj?.status === "no" && statusObj?.plannedDate) {
    return dateOnly(statusObj.plannedDate) || "no";
  }
  return "no";
}

function statusYesNo(statusObj) {
  const lean = statusLean(statusObj);
  return lean === "yes" ? "yes" : "no";
}

function isUncheckedStatus(s) {
  if (!s) return true;
  if (typeof s === "string") return false;
  if (!s.checkedAt) return true;
  return /No AI check yet/i.test(String(s.nore || ""));
}

/** Match site legend: green / yellow / red / other (unchecked). */
function fieldKind(statusObj) {
  if (isUncheckedStatus(statusObj)) return "unchecked";
  if (statusObj?.status === "yes") return "post-quantum";
  if (statusObj?.status === "no" && statusObj?.plannedDate) return "planned";
  return "vulnerable";
}

function leanToStatusObj(value, lastCheckedAt) {
  const lean = statusLean(value);
  if (lean === "yes") {
    return { status: "yes", checkedAt: lastCheckedAt || null };
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(lean)) {
    return { status: "no", plannedDate: lean, checkedAt: lastCheckedAt || null };
  }
  return { status: "no", checkedAt: lastCheckedAt || null };
}

function statusesForRow(row, ai) {
  const key = String(row?.symbol || "").toLowerCase();
  const entry = key ? ai?.[key] : null;
  if (entry?.signatures && entry?.addresses && entry?.transactions) {
    return entry;
  }
  return {
    signatures: leanToStatusObj(row?.signatures, row?.lastCheckedAt),
    addresses: leanToStatusObj(row?.addresses, row?.lastCheckedAt),
    transactions: leanToStatusObj(row?.transactions, row?.lastCheckedAt),
    lastCheckedAt: row?.lastCheckedAt || null,
  };
}

function coinColorBucket(statuses) {
  const kinds = [
    fieldKind(statuses.signatures),
    fieldKind(statuses.addresses),
    fieldKind(statuses.transactions),
  ];
  const pqCount = kinds.filter((k) => k === "post-quantum").length;
  // green = fully PQ; blue = partial PQ; yellow = planned; red = vulnerable
  if (pqCount === 3) return "green";
  if (pqCount > 0) return "blue";
  if (kinds.includes("planned")) return "yellow";
  if (kinds.some((k) => k === "vulnerable")) return "red";
  return "other";
}

/**
 * Market-cap weighted readiness mix. Run after markets scrape, before CoinGecko.
 */
async function writeCapitalizationDistribution(rows, ai = {}) {
  let total = 0;
  let green = 0;
  let blue = 0;
  let yellow = 0;
  let red = 0;
  let other = 0;
  let counted = 0;

  for (const coin of rows) {
    const mcap = Number(coin.marketCapUsd);
    if (!Number.isFinite(mcap) || mcap <= 0) continue;
    counted += 1;
    total += mcap;
    const bucket = coinColorBucket(statusesForRow(coin, ai));
    if (bucket === "green") green += mcap;
    else if (bucket === "blue") blue += mcap;
    else if (bucket === "yellow") yellow += mcap;
    else if (bucket === "red") red += mcap;
    else other += mcap;
  }

  const pct = (part) => (total > 0 ? (part / total) * 100 : 0);
  const stats = {
    generatedAt: new Date().toISOString(),
    title: "Capitalization distribution",
    totalMarketCapUsd: total,
    coinsWithMarketCap: counted,
    greenUsd: green,
    blueUsd: blue,
    yellowUsd: yellow,
    redUsd: red,
    otherUsd: other,
    greenPct: pct(green),
    bluePct: pct(blue),
    yellowPct: pct(yellow),
    redPct: pct(red),
    otherPct: pct(other),
  };

  await writeJson(paths.stats, stats);
  console.log(
    `[stats] capitalization distribution: ` +
      `total=$${Math.round(total).toLocaleString("en-US")} ` +
      `green=${stats.greenPct.toFixed(2)}% ` +
      `blue=${stats.bluePct.toFixed(2)}% ` +
      `yellow=${stats.yellowPct.toFixed(2)}% ` +
      `red=${stats.redPct.toFixed(2)}% ` +
      `other=${stats.otherPct.toFixed(2)}%`
  );
  return stats;
}

function needsFirstAiCheck(statuses) {
  if (!statuses) return true;
  return (
    isUncheckedStatus(statuses.signatures) ||
    isUncheckedStatus(statuses.addresses) ||
    isUncheckedStatus(statuses.transactions)
  );
}

function formatPlannedDate(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatStatusLog(label, s) {
  const status = s?.status ?? "?";
  if (status === "no") {
    const planned = formatPlannedDate(s?.plannedDate);
    return planned ? `${label}=${planned}` : `${label}=no`;
  }
  return `${label}=${status}`;
}

function unwrapArgValue(raw) {
  if (raw == null) return "";
  let value = String(raw).trim();
  if (
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith('"') && value.endsWith('"'))
  ) {
    value = value.slice(1, -1);
  }
  return value.trim();
}

function parseCliArgs(argv) {
  let skip = 0;
  let skipMarkets = false;
  let forceTicker = null;
  let checkTicker = null;
  let checkName = null;
  let noAi = false;
  let onlyCoingecko = false;
  let updateFavicon = false;
  let concurrency = DEFAULT_CONCURRENCY;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--update-favicon") {
      updateFavicon = true;
      continue;
    }
    if (arg === "--only-coingecko") {
      onlyCoingecko = true;
      continue;
    }
    if (arg === "--no-ai") {
      noAi = true;
      continue;
    }
    if (arg === "--check") {
      const raw = unwrapArgValue(argv[i + 1]);
      if (!raw || String(raw).startsWith("-")) {
        throw new Error("Invalid --check value: (empty)");
      }
      checkTicker = raw.toUpperCase();
      i += 1;
      continue;
    }
    if (arg.startsWith("--check=")) {
      const raw = unwrapArgValue(arg.slice("--check=".length));
      if (!raw) throw new Error(`Invalid ${arg}`);
      checkTicker = raw.toUpperCase();
      continue;
    }
    if (arg === "--name") {
      const raw = unwrapArgValue(argv[i + 1]);
      if (!raw || String(raw).startsWith("-")) {
        throw new Error("Invalid --name value: (empty)");
      }
      checkName = raw;
      i += 1;
      continue;
    }
    if (arg.startsWith("--name=")) {
      const raw = unwrapArgValue(arg.slice("--name=".length));
      if (!raw) throw new Error(`Invalid ${arg}`);
      checkName = raw;
      continue;
    }
    if (arg === "--skip") {
      // Bare --skip / --skip=0: reuse coins.json list (still refresh CMC caps/GitHub).
      // --skip N: also skip AI for the first N coins in aiOrder.
      skipMarkets = true;
      const raw = argv[i + 1];
      const n = Number(raw);
      if (raw != null && !String(raw).startsWith("-") && Number.isInteger(n) && n >= 0) {
        skip = n;
        i += 1;
      } else {
        skip = 0;
      }
      continue;
    }
    if (arg.startsWith("--skip=")) {
      skipMarkets = true;
      const raw = arg.slice("--skip=".length);
      const n = Number(raw === "" ? 0 : raw);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`Invalid ${arg}`);
      }
      skip = n;
      continue;
    }
    if (arg === "--force") {
      const raw = unwrapArgValue(argv[i + 1]);
      if (!raw) throw new Error("Invalid --force value: (empty)");
      forceTicker = raw.toUpperCase();
      i += 1;
      continue;
    }
    if (arg.startsWith("--force=")) {
      const raw = unwrapArgValue(arg.slice("--force=".length));
      if (!raw) throw new Error(`Invalid ${arg}`);
      forceTicker = raw.toUpperCase();
      continue;
    }
    if (arg === "--concurrency" || arg === "--jobs") {
      const raw = argv[i + 1];
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid ${arg} value: ${raw}`);
      }
      concurrency = n;
      i += 1;
      continue;
    }
    if (arg.startsWith("--concurrency=") || arg.startsWith("--jobs=")) {
      const n = Number(arg.slice(arg.indexOf("=") + 1));
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid ${arg}`);
      }
      concurrency = n;
      continue;
    }
  }
  return {
    skip,
    skipMarkets,
    forceTicker,
    checkTicker,
    checkName,
    noAi,
    onlyCoingecko,
    updateFavicon,
    concurrency,
  };
}

/**
 * One-off AI check for any project (need not be in top-800 / forced list).
 * Prints the xAI result and saves under data/ai.json[symbol]; does not edit coins.json.
 */
async function runCheck(symbol, nameHint) {
  const XAI_API_KEY = process.env.XAI_API_KEY;
  if (!XAI_API_KEY) throw new Error("Missing secret: XAI_API_KEY");

  const sym = String(symbol || "").toUpperCase();
  if (!sym) throw new Error("--check requires a ticker symbol");

  const previousCoins = await readJson(paths.coins, []);
  const forcedList = await readJson(paths.forced, { coins: [] });
  const known =
    previousCoins.find((c) => String(c.symbol || "").toUpperCase() === sym) ||
    (forcedList.coins || []).find((c) => String(c.symbol || "").toUpperCase() === sym);

  const coin = {
    symbol: sym,
    name: nameHint || known?.name || sym,
    source: known?.source || "check",
    rank: known?.rank ?? null,
    cmcId: null,
    cmcSlug: known?.cmcSlug || null,
    coingeckoId: known?.coingeckoId || null,
  };

  const ai = await readJson(paths.ai, {});
  const previous = ai[sym.toLowerCase()] || null;
  const todayIso = new Date().toISOString();
  // Quiet until analyzeCoinWithXai prints the shaped JSON result.
  const statuses = await analyzeCoinWithXai(XAI_API_KEY, coin, todayIso, {
    logExchange: true,
    previous,
  });

  ai[sym.toLowerCase()] = statuses;
  // persist without chatter — result already printed by analyzeCoinWithXai
  await writeJson(paths.ai, ai);
}

/**
 * Force-refresh AI for one ticker already on the site list.
 * Updates ai.json + that coin's lean PQ fields in coins.json only.
 * Does not refresh markets, stats, sources, logos, github, or CMC listings.
 */
async function runForce(symbol) {
  const XAI_API_KEY = process.env.XAI_API_KEY;
  if (!XAI_API_KEY) throw new Error("Missing secret: XAI_API_KEY");

  const sym = String(symbol || "").toUpperCase();
  if (!sym) throw new Error("--force requires a ticker symbol");

  const rows = await readJson(paths.coins, []);
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("--force requires a non-empty data/coins.json");
  }
  const forcedList = await readJson(paths.forced, { coins: [] });
  const forced =
    (forcedList.coins || []).find(
      (c) => String(c.symbol || "").toUpperCase() === sym
    ) || null;
  let rowIdx = findRowIndexBySymbol(rows, sym);
  if (rowIdx < 0 && forced) {
    rows.push(
      buildCoinRow(
        {
          source: "forced",
          rank: null,
          cmcId: null,
          symbol: forced.symbol,
          name: forced.name,
          cmcSlug: null,
          coingeckoId: forced.coingeckoId || null,
          cmcLogoUrl: null,
        },
        { statuses: null, marketCapUpdatedAt: null }
      )
    );
    rowIdx = rows.length - 1;
  }
  if (rowIdx < 0) {
    throw new Error(`--force=${sym} not found in coins.json / forced list`);
  }

  const row = rows[rowIdx];
  const coin = {
    symbol: String(row.symbol || sym).toUpperCase(),
    name: row.name || forced?.name || sym,
    source: normalizeSource(row.source) || (forced ? "forced" : "top800"),
    rank: row.rank ?? null,
    cmcId: null,
    cmcSlug: row.cmcSlug || null,
    coingeckoId: forced?.coingeckoId || row.coingeckoId || null,
  };

  const key = coin.symbol.toLowerCase();
  const ai = await readJson(paths.ai, {});
  const previous = ai[key] || null;
  const todayIso = new Date().toISOString();
  const statuses = await analyzeCoinWithXai(XAI_API_KEY, coin, todayIso, {
    logExchange: true,
    previous,
  });

  ai[key] = statuses;
  await writeJson(paths.ai, ai);

  applyLeanStatusesToRow(rows[rowIdx], statuses);
  rows[rowIdx] = orderCoinRow(rows[rowIdx]);
  // Write coins.json only — leave markets.json / stats.json / sources.json alone.
  await writeJson(paths.coins, sortRows(rows));
}

/** Cap-distribution pie → favicon.svg + favicon.ico */
async function updateFaviconFromStats(stats, reason) {
  if (!stats || typeof stats !== "object") {
    console.log("[favicon] no stats — skip");
    return false;
  }
  console.log(`[favicon] updating from capitalization distribution (${reason})`);
  const written = await writeFaviconAssets(stats);
  console.log(
    `[favicon] wrote ${path.relative(root, written.svg)}, ` +
      `${path.relative(root, written.ico)} (cache bust v=${written.version})`
  );
  return true;
}

function rowToAiCoin(row, forcedBySymbol) {
  const forced = forcedBySymbol.get(String(row.symbol || "").toLowerCase());
  return {
    source: normalizeSource(row.source) || (forced ? "forced" : "top800"),
    rank: row.rank ?? null,
    cmcId: null,
    symbol: row.symbol,
    name: row.name,
    cmcSlug: row.cmcSlug || null,
    coingeckoId: forced?.coingeckoId || row.coingeckoId || null,
    cmcLogoUrl: null,
  };
}

function sortRows(rows) {
  return [...rows].sort((a, b) => {
    const aCap = a.marketCapUsd ?? -1;
    const bCap = b.marketCapUsd ?? -1;
    if (aCap !== bCap) return bCap - aCap;
    return String(a.symbol || "").localeCompare(String(b.symbol || ""));
  });
}

function statusesOrDefault(statuses) {
  if (statuses?.signatures && statuses?.addresses && statuses?.transactions) {
    return {
      signatures: statuses.signatures,
      addresses: statuses.addresses,
      transactions: statuses.transactions,
      lastCheckedAt: statuses.lastCheckedAt ?? null,
    };
  }
  return {
    signatures: defaultStatus(),
    addresses: defaultStatus(),
    transactions: defaultStatus(),
    lastCheckedAt: null,
  };
}

/** Copy lean yes/no/date (+ lastCheckedAt) onto a coin row (only when AI runs). */
function applyLeanStatusesToRow(row, statuses) {
  const st = statusesOrDefault(statuses);
  row.signatures = statusLean(st.signatures);
  row.addresses = statusLean(st.addresses);
  row.transactions = statusLean(st.transactions);
  row.lastCheckedAt = st.lastCheckedAt;
  return row;
}

/** Prefer existing coins.json lean fields; ai.json only for brand-new rows. */
function statusesForBuild(prev, aiEntry) {
  if (prev && (prev.signatures != null || prev.addresses != null || prev.transactions != null)) {
    return {
      signatures: leanToStatusObj(prev.signatures, prev.lastCheckedAt),
      addresses: leanToStatusObj(prev.addresses, prev.lastCheckedAt),
      transactions: leanToStatusObj(prev.transactions, prev.lastCheckedAt),
      lastCheckedAt: prev.lastCheckedAt || null,
    };
  }
  return aiEntry || null;
}

function findRowIndexBySymbol(rows, symbol) {
  const key = String(symbol || "").toLowerCase();
  if (!key) return -1;
  return rows.findIndex((r) => String(r?.symbol || "").toLowerCase() === key);
}

function roundUsd(value, { money = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (money) return Math.round(n);
  const abs = Math.abs(n);
  if (abs >= 1000) return Math.round(n * 100) / 100;
  if (abs >= 1) return Math.round(n * 1e4) / 1e4;
  if (abs >= 0.01) return Math.round(n * 1e6) / 1e6;
  return Math.round(n * 1e8) / 1e8;
}

function dateOnly(value) {
  if (!value) return null;
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function buildCoinRow(coin, { statuses = null, marketCapUpdatedAt = null } = {}) {
  const st = statusesOrDefault(statuses);
  const marketCapUsd = !isMissingMarketCap(coin.marketCapUsd)
    ? coin.marketCapUsd
    : null;
  return orderCoinRow({
    source: coin.source,
    symbol: coin.symbol,
    name: coin.name,
    cmcSlug: coin.cmcSlug || undefined,
    coingeckoId: coin.coingeckoId || undefined,
    githubUrl: coin.githubUrl || undefined,
    githubCheckedAt: coin.githubCheckedAt || undefined,
    marketCapUsd,
    marketCapUpdatedAt,
    priceUsd: coin.priceUsd,
    priceBaselineUsd: coin.priceBaselineUsd,
    signatures: statusLean(st.signatures),
    addresses: statusLean(st.addresses),
    transactions: statusLean(st.transactions),
    lastCheckedAt: st.lastCheckedAt,
  });
}

function normalizeSource(value) {
  const s = String(value || "");
  if (s === "top300" || s === "top800") return "top800";
  if (s === "forced") return "forced";
  return s || "top800";
}

/** Lean coin row: "yes" | "no" | "YYYY-MM-DD" (AI why/sources stay in ai.json). */
function orderCoinRow(row) {
  const out = {
    symbol: row.symbol,
    name: row.name,
  };
  if (row.cmcSlug) out.cmcSlug = String(row.cmcSlug);
  if (row.coingeckoId) out.coingeckoId = String(row.coingeckoId);
  if (row.githubUrl) out.githubUrl = row.githubUrl;
  const ghChecked = dateOnly(row.githubCheckedAt);
  if (ghChecked) out.githubCheckedAt = ghChecked;
  out.marketCapUsd = roundUsd(row.marketCapUsd, { money: true });
  const price = roundUsd(row.priceUsd);
  if (price != null) out.priceUsd = price;
  const baseline = roundUsd(row.priceBaselineUsd);
  if (baseline != null) out.priceBaselineUsd = baseline;
  if (row.priceBaselineDate) out.priceBaselineDate = dateOnly(row.priceBaselineDate);
  if (row.marketCapUpdatedAt) {
    out.marketCapUpdatedAt = dateOnly(row.marketCapUpdatedAt);
  }
  out.signatures = statusLean(row.signatures);
  out.addresses = statusLean(row.addresses);
  out.transactions = statusLean(row.transactions);
  const checked = dateOnly(row.lastCheckedAt);
  out.lastCheckedAt = checked;
  out.source = normalizeSource(row.source);
  return out;
}

function orderMarketsMap(marketsBySymbol) {
  const out = {};
  for (const key of Object.keys(marketsBySymbol || {}).sort()) {
    const list = marketsBySymbol[key];
    if (!Array.isArray(list) || list.length === 0) continue;
    out[key] = list.filter(Boolean).slice(0, 10);
  }
  return out;
}

/**
 * Snapshot current in-memory coin rows to data/coins.json (+ sources.json).
 * Writes a market-cap-sorted copy to disk but does not reorder `rows` in memory
 * (reordering mid-run used to scramble AI/github updates by stale index).
 */
async function persistCoins(rows, note) {
  for (let i = 0; i < rows.length; i += 1) {
    rows[i] = orderCoinRow(rows[i]);
  }
  const sorted = sortRows(rows);
  const sourcesPayload = {
    generatedAt: new Date().toISOString(),
    totalCoins: sorted.length,
    top800Count: sorted.filter((r) => r.source === "top800").length,
    forcedCount: sorted.filter((r) => r.source === "forced").length,
    notes: `Generated by scripts/update.mjs (${note})`,
  };
  await writeJson(paths.coins, sorted);
  await writeJson(paths.sources, sourcesPayload);
  console.log(`[coins] wrote ${sorted.length} (${note})`);
}

async function persistMarkets(marketsBySymbol, note) {
  const ordered = orderMarketsMap(marketsBySymbol);
  await writeJson(paths.markets, ordered);
  console.log(
    `[markets] wrote ${Object.keys(ordered).length} symbols (${note})`
  );
}

async function persistAi(ai, note) {
  await writeJson(paths.ai, ai);
  console.log(`[ai] wrote ${Object.keys(ai).length} entries (${note})`);
}

/**
 * Refresh market caps: CMC verified → CMC unverified → keep prior → CoinGecko.
 * CMC chart baselines are skipped when skipBaseline is true (--skip).
 */
async function refreshRowMarketCaps(apiKey, rows, { skipBaseline = false } = {}) {
  const stubs = rows.map((r) => ({
    symbol: r.symbol,
    name: r.name,
    cmcId: null,
    cmcSlug: r.cmcSlug || null,
    coingeckoId: r.coingeckoId || null,
    marketCapUsd: null,
    cmcLogoUrl: null,
  }));

  console.log(`[market] CMC quotes for ${stubs.length} coins (verified → unverified)`);
  await fillMarketCapsFromCmc(apiKey, stubs, { onlyMissing: false });

  const updatedAt = new Date().toISOString();
  let fromCmc = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const s = stubs[i];
    const mc = isMissingMarketCap(s.marketCapUsd) ? null : s.marketCapUsd;
    const price = Number(s.priceUsd);
    if (mc != null) {
      rows[i].marketCapUsd = mc;
      rows[i].marketCapUpdatedAt = updatedAt;
      fromCmc += 1;
    }
    if (Number.isFinite(price) && price > 0) rows[i].priceUsd = price;
    if (!rows[i].coingeckoId && s.coingeckoId) {
      rows[i].coingeckoId = s.coingeckoId;
    }
    delete rows[i].id;
    delete rows[i].rank;
    delete rows[i].marketCapSource;
    delete rows[i].marketCapUnverified;
    delete rows[i].cmcLogoUrl;
    delete rows[i].coingeckoImageUrl;
  }

  const stillMissing = rows.filter((r) => isMissingMarketCap(r.marketCapUsd));
  if (stillMissing.length) {
    console.log(
      `[market] CoinGecko fallback for ${stillMissing.length} coins still missing mcap`
    );
    const cgWork = stillMissing.map((r) => ({
      symbol: r.symbol,
      name: r.name,
      coingeckoId: r.coingeckoId || null,
      marketCapUsd: r.marketCapUsd,
      priceUsd: r.priceUsd,
    }));
    await fillMissingMarketCapsAndImagesFromCoingecko(cgWork);
    const bySym = new Map(
      cgWork.map((c) => [String(c.symbol || "").toLowerCase(), c])
    );
    let fromCg = 0;
    for (const row of rows) {
      const hit = bySym.get(String(row.symbol || "").toLowerCase());
      if (!hit) continue;
      if (isMissingMarketCap(row.marketCapUsd) && !isMissingMarketCap(hit.marketCapUsd)) {
        row.marketCapUsd = hit.marketCapUsd;
        row.marketCapUpdatedAt = updatedAt;
        fromCg += 1;
      }
      if (!row.coingeckoId && hit.coingeckoId) row.coingeckoId = hit.coingeckoId;
      if (
        (row.priceUsd == null || !(Number(row.priceUsd) > 0)) &&
        Number(hit.priceUsd) > 0
      ) {
        row.priceUsd = hit.priceUsd;
      }
    }
    console.log(`[market] CoinGecko filled=${fromCg}`);
  }

  if (skipBaseline) {
    console.log(`[market] skipping baseline fill (--skip/--force)`);
  } else {
    // Prefer existing baseline → CMC chart lerp → CoinGecko chart lerp.
    const baselineStubs = rows.map((r) => ({
      symbol: r.symbol,
      name: r.name,
      cmcId: null,
      coingeckoId: r.coingeckoId || null,
      priceBaselineUsd: Number(r.priceBaselineUsd) > 0 ? r.priceBaselineUsd : null,
      priceBaselineDate: r.priceBaselineDate || null,
    }));
    await fillBaselinePricesFromCmcChart(baselineStubs, {
      date: PRICE_BASELINE_DATE,
      force: false,
    });
    let fromCmcBase = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const b = baselineStubs[i];
      if (Number(rows[i].priceBaselineUsd) > 0) continue;
      if (!(Number(b.priceBaselineUsd) > 0)) continue;
      rows[i].priceBaselineUsd = b.priceBaselineUsd;
      rows[i].priceBaselineDate = b.priceBaselineDate || PRICE_BASELINE_DATE;
      fromCmcBase += 1;
    }

    const still = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (Number(rows[i].priceBaselineUsd) > 0) continue;
      still.push({
        row: rows[i],
        stub: {
          symbol: rows[i].symbol,
          name: rows[i].name,
          coingeckoId: rows[i].coingeckoId || baselineStubs[i].coingeckoId || null,
          priceBaselineUsd: null,
          priceBaselineDate: null,
        },
      });
    }
    let fromCgBase = 0;
    if (still.length) {
      console.log(
        `[market] CoinGecko baseline fallback for ${still.length} coins`
      );
      await fillBaselinePricesFromCoingecko(
        still.map((s) => s.stub),
        { date: PRICE_BASELINE_DATE }
      );
      for (const { row, stub } of still) {
        if (!(Number(stub.priceBaselineUsd) > 0)) continue;
        row.priceBaselineUsd = stub.priceBaselineUsd;
        row.priceBaselineDate = stub.priceBaselineDate || PRICE_BASELINE_DATE;
        if (!row.coingeckoId && stub.coingeckoId) {
          row.coingeckoId = stub.coingeckoId;
        }
        fromCgBase += 1;
      }
    }

    const have = rows.filter((r) => Number(r.priceBaselineUsd) > 0).length;
    console.log(
      `[market] baselines ${PRICE_BASELINE_DATE}: ` +
        `kept/existing + cmc_new=${fromCmcBase} cg_new=${fromCgBase} ` +
        `have=${have}/${rows.length}`
    );
  }

  const missing = rows.filter((r) => isMissingMarketCap(r.marketCapUsd)).length;
  console.log(
    `[market] caps: cmc=${fromCmc} still_missing=${missing}`
  );
  await persistCoins(rows, "after marketcap refresh");
  return fromCmc;
}

function githubWorkItems(rows, forcedBySymbol) {
  return rows.map((r) => {
    const key = String(r.symbol || "").toLowerCase();
    const forced = forcedBySymbol?.get(key);
    return {
      symbol: r.symbol,
      name: r.name,
      cmcId: null,
      coingeckoId: forced?.coingeckoId || r.coingeckoId || null,
      githubUrl: r.githubUrl || null,
      githubCheckedAt: r.githubCheckedAt || null,
      cmcLogoUrl: null,
    };
  });
}

/** Copy only missing fields from work → rows (never overwrite existing). */
function applyGithubWork(rows, work) {
  const bySymbol = new Map(
    (work || [])
      .filter((w) => w?.symbol)
      .map((w) => [String(w.symbol).toLowerCase(), w])
  );
  let filled = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const key = String(rows[i]?.symbol || "").toLowerCase();
    const item = key ? bySymbol.get(key) : null;
    if (!item) continue;
    let changed = false;
    if (!rows[i].githubUrl && item.githubUrl) {
      rows[i].githubUrl = item.githubUrl;
      changed = true;
    }
    if (!rows[i].githubCheckedAt && item.githubCheckedAt) {
      rows[i].githubCheckedAt = item.githubCheckedAt;
      changed = true;
    }
    if (!rows[i].coingeckoId && item.coingeckoId) {
      rows[i].coingeckoId = item.coingeckoId;
      changed = true;
    }
    if (changed) filled += 1;
  }
  return filled;
}

/** Prefer existing github → CMC → (CoinGecko later). */
async function backfillGithubFromCmc(apiKey, rows, forcedBySymbol) {
  const work = githubWorkItems(rows, forcedBySymbol);
  await fillMissingGithubFromCmc(apiKey, work);
  const filled = applyGithubWork(rows, work);
  const withGh = rows.filter((r) => r.githubUrl).length;
  console.log(
    `[github] CMC wrote ${filled} new links; ${withGh}/${rows.length} coins have GitHub`
  );
  await persistCoins(rows, "after cmc github");
  return withGh;
}

/**
 * Logos: keep existing file → CMC image → CoinGecko image.
 * `listingBySymbol` may supply cmcLogoUrl from the CMC listings response.
 */
async function ensureLogos(apiKey, rows, listingBySymbol = null) {
  await mkdir(LOGO_DIR, { recursive: true });
  const need = [];
  let existed = 0;
  for (const row of rows) {
    const outPath = logoPathFor(row.symbol);
    if (await fileExists(outPath)) {
      existed += 1;
      continue;
    }
    need.push(row);
  }
  if (need.length === 0) {
    console.log(`[logo] all ${existed} logos already on disk`);
    return;
  }
  console.log(`[logo] missing=${need.length} (keeping ${existed} existing)`);

  const work = need.map((r) => {
    const key = String(r.symbol || "").toLowerCase();
    const listed = listingBySymbol?.get(key);
    return {
      symbol: r.symbol,
      name: r.name,
      coingeckoId: r.coingeckoId || null,
      cmcLogoUrl: listed?.cmcLogoUrl || null,
      coingeckoImageUrl: null,
    };
  });

  let fromCmcUrl = 0;
  for (const item of work) {
    if (!item.cmcLogoUrl) continue;
    if (await downloadLogo(item.cmcLogoUrl, logoPathFor(item.symbol))) {
      fromCmcUrl += 1;
      item._haveLogo = true;
    }
  }

  const still = work.filter((c) => !c._haveLogo);
  if (still.length && apiKey) {
    await fillMissingLogoUrlsFromCmc(apiKey, still);
    for (const item of still) {
      if (!item.cmcLogoUrl) continue;
      if (await downloadLogo(item.cmcLogoUrl, logoPathFor(item.symbol))) {
        fromCmcUrl += 1;
        item._haveLogo = true;
      }
    }
  }

  const needCg = work.filter((c) => !c._haveLogo);
  let fromCg = 0;
  if (needCg.length) {
    console.log(`[logo] CoinGecko fallback for ${needCg.length}`);
    // marketCapUsd=1 so markets helper only fills images (mcap already "present").
    const cgRefs = needCg.map((c) => ({
      symbol: c.symbol,
      name: c.name,
      coingeckoId: c.coingeckoId || null,
      marketCapUsd: 1,
      coingeckoImageUrl: null,
    }));
    await fillMissingMarketCapsAndImagesFromCoingecko(cgRefs);
    for (let i = 0; i < needCg.length; i += 1) {
      if (cgRefs[i].coingeckoId && !needCg[i].coingeckoId) {
        needCg[i].coingeckoId = cgRefs[i].coingeckoId;
      }
      const img = cgRefs[i].coingeckoImageUrl;
      if (!img) continue;
      if (await downloadLogo(img, logoPathFor(needCg[i].symbol))) fromCg += 1;
    }
    const bySym = new Map(
      needCg
        .filter((c) => c.coingeckoId)
        .map((c) => [String(c.symbol).toLowerCase(), c.coingeckoId])
    );
    for (const row of rows) {
      if (row.coingeckoId) continue;
      const id = bySym.get(String(row.symbol || "").toLowerCase());
      if (id) row.coingeckoId = id;
    }
  }

  console.log(`[logo] downloaded cmc=${fromCmcUrl} coingecko=${fromCg}`);
}

/**
 * Script-generated market data:
 * - data/exchanges.json — shortname → { name, url } from CMC rankings
 * - data/markets.json — symbol → up to 10 CEX shortnames (append-only when missing)
 */
async function appendMissingBuyMarkets(rows, marketsBySymbol) {
  const existingExchanges = await readJson(paths.exchanges, {});
  const exchanges = await appendMissingExchanges(existingExchanges);
  await writeJson(paths.exchanges, exchanges);
  console.log(
    `[exchanges] wrote data/exchanges.json (${Object.keys(exchanges).length})`
  );

  const filled = await fillMissingCoinMarkets(rows, marketsBySymbol);
  if (filled > 0) {
    await persistMarkets(marketsBySymbol, "after coin markets");
  }
  const withMarkets = Object.keys(orderMarketsMap(marketsBySymbol)).length;
  console.log(
    `[markets] coins with markets=${withMarkets}/${rows.length} (filled=${filled})`
  );
}

/** Slow CoinGecko GitHub fill — run last, after market-cap sort is written. */
async function backfillGithubFromCoingecko(rows, forcedBySymbol) {
  const work = githubWorkItems(rows, forcedBySymbol);
  const missing = work.filter((c) => !c.githubUrl && !c.githubCheckedAt).length;
  if (missing === 0) {
    console.log("[github] CoinGecko: nothing left to fill (url or already checked)");
    return 0;
  }
  console.log(`[github] CoinGecko fallback for ${missing} coins (after sort)`);
  let sinceFlush = 0;
  await fillMissingGithubFromCoingecko(work, {
    onChecked: async () => {
      applyGithubWork(rows, work);
      sinceFlush += 1;
      // Persist often so Ctrl+C / 429 stop keeps "already checked" progress.
      if (sinceFlush >= 10) {
        sinceFlush = 0;
        await persistCoins(rows, "coingecko github progress");
      }
    },
  });
  const filled = applyGithubWork(rows, work);
  const withGh = rows.filter((r) => r.githubUrl).length;
  const checked = rows.filter((r) => r.githubCheckedAt && !r.githubUrl).length;
  console.log(
    `[github] CoinGecko wrote ${filled} new links; ${withGh}/${rows.length} have GitHub; ${checked} checked-no-repo`
  );
  await persistCoins(rows, "after coingecko github");
  return filled;
}

/**
 * Prefer existing cmcSlug / coingeckoId. Resolve only when missing
 * (new coins, or older rows that never got ids).
 */
async function resolveMissingProfiles(rows, forcedBySymbol) {
  await ensureProfileUrls(rows, { forcedBySymbol });
}

async function main() {
  await loadDotEnv();
  const {
    skip,
    skipMarkets,
    forceTicker,
    checkTicker,
    checkName,
    noAi,
    onlyCoingecko,
    updateFavicon,
    concurrency,
  } = parseCliArgs(process.argv.slice(2));
  if (checkTicker) {
    if (forceTicker || skipMarkets || noAi || onlyCoingecko || updateFavicon) {
      throw new Error("Cannot combine --check with --force / --skip / --no-ai / --only-coingecko / --update-favicon");
    }
    await runCheck(checkTicker, checkName);
    return { skipBeforeDeploy: true };
  }
  if (forceTicker) {
    if (skipMarkets || noAi || onlyCoingecko || updateFavicon) {
      throw new Error("Cannot combine --force with --skip / --no-ai / --only-coingecko / --update-favicon");
    }
    if (checkName) {
      throw new Error("--name requires --check=TICKER (not --force)");
    }
    await runForce(forceTicker);
    return { skipBeforeDeploy: true };
  }
  if (checkName && !checkTicker) {
    throw new Error("--name requires --check=TICKER");
  }
  if (onlyCoingecko && (skipMarkets || noAi)) {
    throw new Error("Cannot combine --only-coingecko with --skip / --no-ai");
  }

  // Favicon refresh runs at the start (forced or once/month by mtime).
  const faviconStale = await faviconNeedsMonthlyRefresh();
  const needFavicon = updateFavicon || faviconStale;
  if (needFavicon) {
    const reason = updateFavicon ? "--update-favicon" : "mtime older than 30 days";
    await updateFaviconFromStats(await readJson(paths.stats, null), reason);
  } else {
    console.log("[favicon] up to date (< 30 days), skip");
  }
  // Bare --update-favicon: regenerate icons and exit (no API keys).
  if (updateFavicon && process.argv.slice(2).every((a) => a === "--update-favicon")) {
    console.log("[done] favicon only");
    return { skipBeforeDeploy: true };
  }

  const forcedList = await readJson(paths.forced, { coins: [] });
  const forcedBySymbol = new Map(
    (forcedList.coins || [])
      .filter((c) => c?.symbol)
      .map((c) => [String(c.symbol).toLowerCase(), c])
  );

  if (onlyCoingecko) {
    const rows = await readJson(paths.coins, []);
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error("--only-coingecko requires a non-empty data/coins.json");
    }
    console.log(
      `[coingecko] --only-coingecko: GitHub backfill for ${rows.length} coins (no CMC/AI/markets)`
    );
    await backfillGithubFromCoingecko(rows, forcedBySymbol);
    console.log(`[done] ${rows.length} coins (coingecko only)`);
    return;
  }

  const CMC_API_KEY = process.env.CMC_API_KEY;
  const XAI_API_KEY = process.env.XAI_API_KEY;
  if (!noAi && !XAI_API_KEY) {
    throw new Error("Missing secret: XAI_API_KEY (or pass --no-ai)");
  }
  if (!CMC_API_KEY) {
    throw new Error("Missing secret: CMC_API_KEY (needed for market-cap fallback)");
  }
  if (XAI_API_KEY) {
    console.log(
      `[env] XAI_API_KEY loaded (${XAI_API_KEY.slice(0, 8)}… len=${XAI_API_KEY.length})`
    );
  }
  if (noAi) {
    console.log("[ai] --no-ai: skipping all AI checks");
  } else if (skipMarkets) {
    console.log(
      skip > 0
        ? `[skip] --skip=${skip}: reusing markets.json; AI skip first ${skip}`
        : `[skip] --skip=0: reusing markets.json; AI for all due coins`
    );
  }
  if (!noAi) console.log(`[ai] concurrency=${concurrency}`);

  await mkdir(LOGO_DIR, { recursive: true });

  const previousCoins = await readJson(paths.coins, []);
  const ai = await readJson(paths.ai, {});
  const marketsBySymbol = await readJson(paths.markets, {});

  let merged;
  let rows;

  if (skipMarkets) {
    if (!Array.isArray(previousCoins) || previousCoins.length === 0) {
      throw new Error(
        "--skip requires a non-empty data/coins.json (run once without --skip)"
      );
    }
    rows = previousCoins.map((row) => ({ ...row }));
    // Ensure newly added forced coins appear even when markets are skipped.
    const seen = new Set(rows.map((r) => String(r.symbol || "").toLowerCase()));
    for (const extra of forcedList.coins || []) {
      const key = String(extra.symbol || "").toLowerCase();
      if (!key || seen.has(key)) continue;
      const coin = {
        source: "forced",
        rank: null,
        cmcId: null,
        symbol: extra.symbol,
        name: extra.name,
        cmcLogoUrl: null,
      };
      rows.push(
        buildCoinRow(coin, { statuses: ai[key] || null, marketCapUpdatedAt: null })
      );
      seen.add(key);
    }
    merged = rows.map((row) => rowToAiCoin(row, forcedBySymbol));
    console.log(`[skip] loaded ${merged.length} coins from coins.json (+ forced gaps)`);
  } else {
    const nForced = (forcedList.coins || []).length;
    const listingLimit = Math.max(1, 800 - nForced + 1);
    console.log(
      `[cmc] fetching top ${listingLimit} (800 − ${nForced} forced + 1)`
    );
    const top800 = await fetchTop800FromCmc(CMC_API_KEY, {
      limit: listingLimit,
    });
    console.log(`[cmc] got ${top800.length} coins`);
    merged = mergeCoins(top800, forcedList.coins || []);
    console.log(`[merge] ${merged.length} coins (${top800.length} listings + forced)`);

    const prevBySymbol = new Map(
      previousCoins
        .filter((c) => c?.symbol)
        .map((c) => [String(c.symbol).toLowerCase(), c])
    );
    // Snapshot right after CMC so the site has the coin list even if later steps abort.
    // Keep prior lean PQ fields; only brand-new coins seed from ai.json.
    rows = merged.map((coin) => {
      const key = String(coin.symbol).toLowerCase();
      const prev = prevBySymbol.get(key);
      // Prefer existing profile / github / baseline from coins.json.
      // Current price/mcap come from quotes next; charts only fill missing baselines.
      return buildCoinRow(
        {
          ...coin,
          githubUrl: prev?.githubUrl,
          githubCheckedAt: prev?.githubCheckedAt,
          cmcSlug: prev?.cmcSlug,
          coingeckoId: prev?.coingeckoId,
          priceBaselineUsd: prev?.priceBaselineUsd,
          priceBaselineDate: prev?.priceBaselineDate,
        },
        {
          statuses: statusesForBuild(prev, ai[key] || null),
          marketCapUpdatedAt: prev?.marketCapUpdatedAt || null,
        }
      );
    });
    await persistCoins(rows, "after cmc");
  }

  const listingBySymbol = new Map(
    (merged || [])
      .filter((c) => c?.symbol)
      .map((c) => [String(c.symbol).toLowerCase(), c])
  );

  // Prefer existing cmcSlug/coingeckoId; resolve only gaps.
  await resolveMissingProfiles(rows, forcedBySymbol);

  // Logos: existing file → CMC → CoinGecko.
  await ensureLogos(CMC_API_KEY, rows, listingBySymbol);
  await persistCoins(rows, "after logos");

  // Market caps: CMC verified → CMC unverified → CoinGecko.
  // CMC chart baselines only on a full run (not --skip).
  await refreshRowMarketCaps(CMC_API_KEY, rows, { skipBaseline: skipMarkets });

  // GitHub: existing → CMC → (CoinGecko later, after AI).
  await backfillGithubFromCmc(CMC_API_KEY, rows, forcedBySymbol);
  // --skip: reuse markets.json; do not scrape exchanges.
  if (!skipMarkets) {
    await appendMissingBuyMarkets(rows, marketsBySymbol);
  } else {
    console.log(`[skip] skipping cmc-web exchanges/markets fill`);
  }

  if (noAi) {
    await persistAi(ai, "final (--no-ai)");
    await persistMarkets(marketsBySymbol, "final (--no-ai)");
    await persistCoins(rows, "final (--no-ai)");
    // After market scrape, before CoinGecko github backfill.
    await writeCapitalizationDistribution(rows, ai);
    await backfillGithubFromCoingecko(rows, forcedBySymbol);
    console.log(`[done] ${rows.length} coins (markets only, no AI)`);
    return;
  }

  const todayIso = new Date().toISOString();
  let aiDone = 0;
  let aiSkipped = 0;
  let aiFailed = 0;

  // AI order: coins from coins-forced.json first, then the rest.
  const forcedKeys = new Set(forcedBySymbol.keys());
  const forcedFirst = merged.filter((coin) =>
    forcedKeys.has(coin.symbol.toLowerCase())
  );
  const aiOrder = [
    ...forcedFirst,
    ...merged.filter((coin) => !forcedKeys.has(coin.symbol.toLowerCase())),
  ];
  console.log(
    `[ai] scanning ${aiOrder.length} coins for AI work ` +
      `(forced first: ${forcedFirst.length})`
  );

  const jobs = [];
  let skippedByFlag = 0;
  let skippedFresh = 0;
  let skippedBelowRank = 0;
  for (let step = 0; step < aiOrder.length; step += 1) {
    const coin = aiOrder[step];
    const scanN = `${step + 1}/${aiOrder.length}`;
    const key = coin.symbol.toLowerCase();
    const cached = ai[key];
    const ttl = ttlDays(coin);
    const eligible = isAiRankEligible(coin);

    // Rank > 200: no AI until they enter top 200 (forced always ok).
    // Once eligible: first check, then 30d (forced / ≤200) / 7d (≤50) refresh.
    const stale = isStale(cached?.lastCheckedAt, ttl);
    const plannedSoon = nearPlannedDate(cached);
    const unchecked = needsFirstAiCheck(cached);
    const needAi = eligible && (unchecked || stale || plannedSoon);
    // --skip never bypasses eligible coins that still say "No AI check yet."
    const skipByFlag = eligible && !unchecked && step < skip;

    if (needAi && !skipByFlag) {
      jobs.push({ coin, key });
      continue;
    }

    aiSkipped += 1;
    let reason = "ai fresh";
    if (skipByFlag) {
      skippedByFlag += 1;
      reason = "--skip";
    } else if (!eligible) {
      skippedBelowRank += 1;
      reason = "rank>200";
    } else {
      skippedFresh += 1;
    }
    // Progress every `--jobs` skips (never a hardcoded ×10).
    if (aiSkipped === 1 || aiSkipped % concurrency === 0) {
      console.log(`[ai] ${scanN} ${coin.symbol} skip (${reason})`);
    }
    // TTL still fresh / below rank gate: leave coins.json lean fields untouched.
  }

  const batchSize = Math.max(1, concurrency);
  const batchCount = Math.ceil(jobs.length / batchSize) || 0;
  for (let j = 0; j < jobs.length; j += 1) {
    jobs[j].n = `${j + 1}/${jobs.length}`;
  }
  const queueSymbols = jobs.map(({ coin }) => coin.symbol);
  console.log(
    `[ai] will check ${jobs.length} ticker(s) with AI` +
      (queueSymbols.length ? `: ${queueSymbols.join(", ")}` : "")
  );
  console.log(
    `[ai] skipped=${aiSkipped} (--skip=${skippedByFlag}, ai fresh=${skippedFresh}, ` +
      `rank>200=${skippedBelowRank}); concurrency=${batchSize} batches=${batchCount}`
  );

  const applyStatuses = (symbol, key, statuses, saveToAi) => {
    if (saveToAi) ai[key] = statuses;
    const rowIdx = findRowIndexBySymbol(rows, symbol);
    if (rowIdx < 0) {
      console.warn(`[ai] ${symbol}: row missing while applying statuses`);
      return;
    }
    applyLeanStatusesToRow(rows[rowIdx], statuses);
  };

  let fatalAiError = null;
  let flushBatch = 0;
  for (let offset = 0; offset < jobs.length; offset += batchSize) {
    if (fatalAiError) break;
    const batch = jobs.slice(offset, offset + batchSize);
    console.log(
      `[ai] batch ${flushBatch + 1}/${batchCount} analyzing ` +
        `${batch.map(({ coin }) => coin.symbol).join(", ")}`
    );

    await Promise.all(
      batch.map(async (job) => {
        if (fatalAiError) return;
        const { coin, n, key } = job;
        console.log(`[ai] ${n} ${coin.symbol} analyzing…`);
        let statuses = ai[key];
        try {
          statuses = await analyzeCoinWithXai(XAI_API_KEY, coin, todayIso, {
            logExchange: false,
            previous: ai[key] || null,
          });
          applyStatuses(coin.symbol, key, statuses, true);
          aiDone += 1;
          console.log(
            `[ai] ${n} ${coin.symbol} done ` +
              `${formatStatusLog("sig", statuses.signatures)} ` +
              `${formatStatusLog("addr", statuses.addresses)} ` +
              `${formatStatusLog("tx", statuses.transactions)}`
          );
        } catch (err) {
          console.error(`[ai] ${n} ${coin.symbol} failed: ${err.message}`);
          if (isFatalAiAuthError(err)) {
            fatalAiError = new Error(
              `xAI auth failed — fix XAI_API_KEY in .env (console.x.ai). Stopping so we don't burn all ${merged.length} coins. Last error: ${err.message}`
            );
            return;
          }
          if (!statuses) {
            statuses = {
              signatures: {
                ...defaultStatus(),
                nore: `AI check failed: ${err.message}`,
              },
              addresses: {
                ...defaultStatus(),
                nore: `AI check failed: ${err.message}`,
              },
              transactions: {
                ...defaultStatus(),
                nore: `AI check failed: ${err.message}`,
              },
              lastCheckedAt: new Date().toISOString(),
            };
          }
          applyStatuses(coin.symbol, key, statuses, false);
          aiFailed += 1;
        }
      })
    );

    flushBatch += 1;
    // AI just updated both ai[key] and the matching coin row — flush together.
    await persistAi(ai, `after ai batch ${flushBatch}`);
    await persistCoins(rows, `after ai batch ${flushBatch} (n=${batch.length})`);
  }

  if (fatalAiError) throw fatalAiError;

  console.log(`[ai] finished: checked=${aiDone} skipped=${aiSkipped} failed=${aiFailed}`);
  await persistAi(ai, "final");
  await persistMarkets(marketsBySymbol, "final");
  await persistCoins(rows, "final");
  // After market scrape (+ AI), before CoinGecko github backfill.
  const stats = await writeCapitalizationDistribution(rows, ai);
  // Refresh favicon again with fresh stats when this run requested/needed it.
  if (needFavicon) {
    await updateFaviconFromStats(stats, "fresh stats");
  }
  await backfillGithubFromCoingecko(rows, forcedBySymbol);
  console.log(`[done] ${rows.length} coins`);
}

main()
  .then(async (result) => {
    if (result?.skipBeforeDeploy) return;
    // Refresh sitemap + IndexNow after every successful update run.
    try {
      const { runBeforeDeploy } = await import("./before-deploy.mjs");
      await runBeforeDeploy();
    } catch (err) {
      console.warn(`[before-deploy] skipped: ${err.message}`);
    }
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
