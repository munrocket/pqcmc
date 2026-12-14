const PAGE_SIZE = 100;
const CACHE_V = document.documentElement.dataset.cache || "0";

function assetUrl(path) {
  const join = path.includes("?") ? "&" : "?";
  return `${path}${join}v=${encodeURIComponent(CACHE_V)}`;
}
const SORT_KEYS = new Set([
  "coin",
  "marketCap",
  "signatures",
  "addresses",
  "transactions",
  "priceTrend",
  "github",
]);
/** URL short names (th-short); `$` → `price` for a clean query value. */
const SORT_URL = {
  coin: "coin",
  marketCap: "mcap",
  signatures: "sign",
  addresses: "addr",
  transactions: "tx",
  priceTrend: "price",
  github: "gh",
};
const SORT_FROM_URL = Object.fromEntries(
  Object.entries(SORT_URL).map(([key, short]) => [short, key])
);
const PRICE_FLAT_PCT = 3;

const DEFAULT_SORT_KEY = "signatures";
const DEFAULT_SORT_DIR = "asc";
const DEFAULT_PAGE = 1;

const state = {
  coins: [],
  exchanges: {},
  ai: null,
  markets: null,
  search: "",
  filter: "all",
  sortKey: DEFAULT_SORT_KEY,
  sortDir: DEFAULT_SORT_DIR,
  page: DEFAULT_PAGE,
};

let aiLoad = null;
let marketsLoad = null;

function maybeRerenderAfterData() {
  const tip = document.getElementById("tip");
  if (tipFrozen || (tip && !tip.hidden)) return;
  render();
}

async function ensureAi() {
  if (state.ai) return state.ai;
  if (!aiLoad) {
    aiLoad = fetch(assetUrl("data/ai.json"))
      .then(async (res) => {
        state.ai = res.ok ? await res.json() : {};
        maybeRerenderAfterData();
        return state.ai;
      })
      .catch(() => {
        state.ai = {};
        return state.ai;
      });
  }
  return aiLoad;
}

async function ensureMarkets() {
  if (state.markets) return state.markets;
  if (!marketsLoad) {
    marketsLoad = fetch(assetUrl("data/markets.json"))
      .then(async (res) => {
        state.markets = res.ok ? await res.json() : {};
        maybeRerenderAfterData();
        return state.markets;
      })
      .catch(() => {
        state.markets = {};
        return state.markets;
      });
  }
  return marketsLoad;
}

function coinLogoPath(coin) {
  const sym = String(coin?.symbol || "").toLowerCase();
  return sym ? `assets/logos/coins/${sym}.png` : "assets/logo.svg";
}

function coinKey(coinOrSymbol) {
  if (coinOrSymbol && typeof coinOrSymbol === "object") {
    return String(coinOrSymbol.symbol || "").toLowerCase();
  }
  return String(coinOrSymbol || "").toLowerCase();
}

function findCoin(symbol) {
  const key = coinKey(symbol);
  return state.coins.find((c) => coinKey(c) === key) || null;
}

function pageRangeLabel(page) {
  const start = (page - 1) * PAGE_SIZE + 1;
  const end = page * PAGE_SIZE;
  return `${start}-${end}`;
}

function pageFromRangeLabel(label) {
  const m = String(label || "").match(/^(\d+)-(\d+)$/);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 1 || end !== start + PAGE_SIZE - 1) return null;
  if ((start - 1) % PAGE_SIZE !== 0) return null;
  return (start - 1) / PAGE_SIZE + 1;
}

function defaultSortDir(key) {
  if (key === "coin") return "asc";
  if (key === "signatures" || key === "addresses" || key === "transactions") {
    return "asc";
  }
  if (key === "github" || key === "priceTrend") return "desc";
  return "desc";
}

function priceChangePct(coin) {
  const cur = Number(coin?.priceUsd);
  const base = Number(coin?.priceBaselineUsd);
  if (!Number.isFinite(cur) || !Number.isFinite(base) || base <= 0) return null;
  return ((cur - base) / base) * 100;
}

function formatUsdPrice(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "n/a";
  const abs = Math.abs(n);
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 4 : abs >= 0.01 ? 6 : 8;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: digits,
  }).format(n);
}

function priceTrend(coin) {
  const pct = priceChangePct(coin);
  if (pct == null) {
    return { kind: "na", arrow: "—", cls: "trend-na", pct: null, label: "No Dec 3 price" };
  }
  if (Math.abs(pct) <= PRICE_FLAT_PCT) {
    return {
      kind: "flat",
      arrow: "→",
      cls: "trend-flat",
      pct,
      label: `Flat since Dec 3 (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)`,
    };
  }
  if (pct > 0) {
    return {
      kind: "up",
      // Same glyph as down (CSS flips it) so stroke weight matches.
      arrow: "↗",
      cls: "trend-up",
      pct,
      label: `Up since Dec 3 (+${pct.toFixed(1)}%)`,
    };
  }
  return {
    kind: "down",
    arrow: "↗",
    cls: "trend-down",
    pct,
    label: `Down since Dec 3 (${pct.toFixed(1)}%)`,
  };
}

function priceTrendDetail(coin) {
  const t = priceTrend(coin);
  const baseDate = coin?.priceBaselineDate || "2026-12-03";
  const baseLabel = formatDate(baseDate);
  if (t.pct == null) {
    return {
      title: "Price Δ",
      result: "No Dec 3 baseline",
      why: `Missing a 00:00 UTC ${baseLabel} price for this coin. The arrow is change since tracker start.`,
      sources: [],
      checked: "",
    };
  }
  const sign = t.pct >= 0 ? "+" : "";
  const now = formatUsdPrice(coin.priceUsd);
  const then = formatUsdPrice(coin.priceBaselineUsd);
  const flatNote =
    t.kind === "flat"
      ? ` Moves within ±${PRICE_FLAT_PCT}% count as flat.`
      : ` Flat means within ±${PRICE_FLAT_PCT}%.`;
  return {
    title: "Price Δ",
    result: t.label,
    why: `${now} now vs ${then} at 00:00 UTC ${baseLabel} (${sign}${t.pct.toFixed(2)}%).${flatNote}`,
    sources: [],
    checked: "",
  };
}

function parseSortParam(raw) {
  if (!raw) return null;
  const m = String(raw).trim().match(/^([a-zA-Z$]+)(?:-(up|down))?$/i);
  if (!m) return null;
  const short = m[1].toLowerCase() === "$" ? "price" : m[1].toLowerCase();
  const key = SORT_FROM_URL[short] || (SORT_KEYS.has(m[1]) ? m[1] : null);
  if (!key) return null;
  let dir = null;
  if (m[2]) dir = m[2].toLowerCase() === "up" ? "asc" : "desc";
  return { key, dir };
}

function sortParamValue(key, dir) {
  const short = SORT_URL[key] || key;
  return `${short}-${dir === "asc" ? "up" : "down"}`;
}

function readUrlState() {
  const params = new URLSearchParams(window.location.search);
  const parsed = parseSortParam(params.get("sort"));
  if (parsed) {
    state.sortKey = parsed.key;
    if (parsed.dir) state.sortDir = parsed.dir;
    else {
      const legacyDir = params.get("dir");
      if (legacyDir === "asc" || legacyDir === "desc") state.sortDir = legacyDir;
      else state.sortDir = defaultSortDir(state.sortKey);
    }
  } else {
    state.sortKey = DEFAULT_SORT_KEY;
    state.sortDir = DEFAULT_SORT_DIR;
  }

  const page = pageFromRangeLabel(params.get("line") || params.get("page"));
  state.page = page || DEFAULT_PAGE;
}

function writeUrlState() {
  const prev = new URLSearchParams(window.location.search);
  const params = new URLSearchParams();
  const isDefaultSort =
    state.sortKey === DEFAULT_SORT_KEY && state.sortDir === DEFAULT_SORT_DIR;
  if (!isDefaultSort) {
    params.set("sort", sortParamValue(state.sortKey, state.sortDir));
  }
  if (state.page !== DEFAULT_PAGE) {
    params.set("line", pageRangeLabel(state.page));
  }
  for (const [key, value] of prev) {
    if (key === "sort" || key === "line" || key === "page" || key === "dir") continue;
    params.append(key, value);
  }

  const query = params.toString();
  const next = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next !== current) {
    history.replaceState(null, "", next);
  }
}

function formatCap(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  const mobile = window.matchMedia("(max-width: 820px)").matches;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: "compact",
    maximumFractionDigits: mobile ? 1 : 2,
  }).format(value);
}

function marketsFor(coin) {
  const key = coinKey(coin);
  const list = state.markets?.[key];
  return Array.isArray(list) ? list.filter(Boolean).slice(0, 10) : [];
}

/** Lean coins.json value: "yes" | "no" | "YYYY-MM-DD" (planned). */
function parseLeanStatus(value, lastCheckedAt) {
  if (value && typeof value === "object") {
    const yes = value.status === "yes";
    return {
      status: yes ? "yes" : "no",
      nore: value.nore || (lastCheckedAt ? "" : "No AI check yet."),
      checkedAt: value.checkedAt || lastCheckedAt || null,
      sources: Array.isArray(value.sources) ? value.sources : [],
      plannedDate: value.plannedDate || undefined,
    };
  }
  const raw = String(value || "no");
  if (raw === "yes") {
    return {
      status: "yes",
      nore: lastCheckedAt ? "" : "No AI check yet.",
      checkedAt: lastCheckedAt || null,
      sources: [],
    };
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    return {
      status: "no",
      plannedDate: raw.slice(0, 10),
      nore: lastCheckedAt ? "" : "No AI check yet.",
      checkedAt: lastCheckedAt || null,
      sources: [],
    };
  }
  return {
    status: "no",
    nore: lastCheckedAt ? "" : "No AI check yet.",
    checkedAt: lastCheckedAt || null,
    sources: [],
  };
}

/**
 * ai.json is the source of truth for PQ status / planned dates / rationale.
 * Lean coins.json is only a fast fallback before ai.json finishes loading.
 */
function coinStatus(coin, field) {
  const lean = parseLeanStatus(coin?.[field], coin?.lastCheckedAt);
  const key = coinKey(coin);
  const fromAi = state.ai?.[key]?.[field];
  if (!fromAi || typeof fromAi !== "object") return lean;
  const aiStatus = fromAi.status === "yes" ? "yes" : "no";
  const aiPlanned =
    aiStatus === "no" && fromAi.plannedDate
      ? String(fromAi.plannedDate).slice(0, 10)
      : undefined;
  return {
    ...fromAi,
    status: aiStatus,
    plannedDate: aiPlanned || lean.plannedDate,
    checkedAt: fromAi.checkedAt || lean.checkedAt,
  };
}

function exchangeLabel(shortname) {
  return state.exchanges[shortname]?.name || shortname;
}

function exchangeUrl(shortname) {
  return state.exchanges[shortname]?.url || null;
}

/** CoinMarketCap + CoinGecko profile URLs from coins.json fields. */
function coinProfileUrls(coin) {
  const urls = [];
  if (coin?.cmcSlug) {
    urls.push(`https://coinmarketcap.com/currencies/${coin.cmcSlug}/`);
  }
  if (coin?.coingeckoId) {
    urls.push(`https://www.coingecko.com/en/coins/${coin.coingeckoId}`);
  }
  return urls;
}

function coinNameDetail(coin) {
  const sym = String(coin?.symbol || "").toUpperCase();
  const sources = coinProfileUrls(coin);
  return {
    title: coin?.name || sym || "Coin",
    result: sym ? `${coin.name} (${sym})` : String(coin?.name || "Coin"),
    why: sources.length
      ? "Official listing pages on CoinMarketCap and CoinGecko."
      : "Profile links not resolved yet.",
    sources,
    checked: "",
  };
}

function githubDetail(coin) {
  const gh = coin?.githubUrl;
  if (!gh) {
    return {
      title: "GitHub",
      result: "No repository linked",
      why: "",
      sources: [],
      checked: "",
    };
  }
  let label = gh;
  try {
    const u = new URL(gh);
    label = `${u.hostname.replace(/^www\./, "")}${u.pathname}`.replace(/\/$/, "");
  } catch {
    /* keep raw */
  }
  return {
    title: "GitHub",
    result: label,
    why: "Source repository for this project.",
    sources: [gh],
    checked: "",
  };
}

function marketsDetail(coin) {
  if (!state.markets) {
    return {
      title: "Markets",
      result: "Loading exchanges…",
      why: "",
      sources: [],
      checked: "",
    };
  }
  const list = marketsFor(coin);
  if (!list.length) {
    return {
      title: "Markets",
      result: "No exchanges listed yet.",
      why: "",
      sources: [],
      checked: "",
    };
  }
  const labels = list.map((slug) => exchangeLabel(slug));
  return {
    title: "Markets",
    result: labels.join(", "),
    why: "",
    sources: list.map((slug) => exchangeUrl(slug)).filter(Boolean),
    checked: "",
  };
}

function formatDate(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    const raw = String(value);
    return raw.length >= 10 ? raw.slice(0, 10) : raw;
  }
  return d.toISOString().slice(0, 10);
}

function formatDateShort(value) {
  const full = formatDate(value);
  if (!full || full === "—") return "—";
  // YYYY-MM-DD or YYYY-MM → MM/YY
  const m = full.match(/^(\d{2})(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}`;
  return full;
}

function dualText(full, short) {
  return `<span class="txt-full">${full}</span><span class="txt-short">${short}</span>`;
}

function isUnchecked(statusObj) {
  if (!statusObj) return true;
  return /No AI check yet/i.test(String(statusObj.nore || ""));
}

function statusVisual(statusObj) {
  if (isUnchecked(statusObj)) {
    return {
      cls: "status-gray",
      text: "unchecked",
      short: "—",
      kind: "unchecked",
    };
  }
  if (statusObj.status === "yes") {
    return {
      cls: "status-blue",
      text: "post-quantum",
      short: "PQ",
      kind: "post-quantum",
    };
  }
  if (statusObj.status === "no" && statusObj.plannedDate) {
    const full = statusObj.plannedDate;
    return {
      cls: "status-yellow",
      text: full,
      short: formatDateShort(full),
      kind: "planned",
    };
  }
  return {
    cls: "status-red",
    text: "vulnerable",
    short: "no-PQ",
    kind: "vulnerable",
  };
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function truncateText(value, max = 420) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trim()}…`;
}

const STATUS_FIELD_BLURB = {
  Signatures: "Can ownership proofs resist a quantum computer?",
  Addresses: "Are wallet/account formats based on post-quantum keys?",
  Transactions: "Do on-chain spends verify with post-quantum crypto?",
};

function statusDetail(label, statusObj) {
  const lead = STATUS_FIELD_BLURB[label] || "";
  if (isUnchecked(statusObj)) {
    return {
      title: label,
      result: "Not checked yet",
      lead,
      why: "AI has not reviewed this coin yet.",
      sources: [],
      checked: "",
    };
  }
  const vis = statusVisual(statusObj);
  let result = "Not post-quantum yet";
  if (vis.kind === "post-quantum") result = "Post-quantum in production";
  else if (vis.kind === "planned") {
    result = `Planned ${statusObj.plannedDate || ""}`.trim();
  }
  return {
    title: label,
    result,
    lead,
    why: truncateText(statusObj.nore || "", 420),
    sources: (statusObj.sources || []).filter(Boolean).slice(0, 6),
    checked: statusObj.checkedAt ? formatDate(statusObj.checkedAt) : "",
  };
}

function statusAriaLabel(label, statusObj) {
  const d = statusDetail(label, statusObj);
  const parts = [`${d.title}: ${d.result}`];
  if (d.lead) parts.push(d.lead);
  if (d.why) parts.push(d.why);
  return parts.join(". ");
}

function detailHtml(detail) {
  const sourceLinks = (detail.sources || [])
    .map((url) => {
      let host = url;
      try {
        host = new URL(url).hostname.replace(/^www\./, "");
      } catch {
        /* keep raw */
      }
      return `<li><a href="${escapeAttr(url)}" target="_blank" rel="noreferrer noopener">${escapeHtml(host)}</a></li>`;
    })
    .join("");
  return `
    <p class="detail-kicker">${escapeHtml(detail.title)}</p>
    <p class="detail-result">${escapeHtml(detail.result)}</p>
    ${detail.lead ? `<p class="detail-lead">${escapeHtml(detail.lead)}</p>` : ""}
    ${detail.why ? `<p class="detail-why">${escapeHtml(detail.why)}</p>` : ""}
    ${
      sourceLinks
        ? `<div class="detail-sources"><p class="detail-label">Sources</p><ul>${sourceLinks}</ul></div>`
        : ""
    }
    ${detail.checked ? `<p class="detail-meta">Updated ${escapeHtml(detail.checked)}</p>` : ""}
  `;
}

function fieldKinds(coin) {
  return ["signatures", "addresses", "transactions"].map(
    (field) => statusVisual(coinStatus(coin, field)).kind
  );
}

function isFullyGreen(coin) {
  return fieldKinds(coin).every((k) => k === "post-quantum");
}

function isPartiallyGreen(coin) {
  const kinds = fieldKinds(coin);
  const pq = kinds.filter((k) => k === "post-quantum").length;
  return pq > 0 && pq < 3;
}

/** Shared readiness buckets: full / partial / planned / vulnerable / other. */
function coinReadiness(coin) {
  if (isFullyGreen(coin)) return "full";
  if (isPartiallyGreen(coin)) return "partial";
  const kinds = fieldKinds(coin);
  if (kinds.includes("planned")) return "planned";
  if (kinds.some((k) => k === "vulnerable")) return "vulnerable";
  return "other";
}

/**
 * Sort buckets for sign/addr/tx columns:
 *   up:   FULLY PQ → planned → no-PQ → unchecked
 *   down: unchecked → no-PQ → planned → FULLY PQ
 * Fully PQ = signatures PQ + addresses PQ + transactions PQ.
 * A single PQ column (not all three) sorts just after Fully PQ, before planned.
 */
function statusColumnSortRank(coin, field) {
  if (isFullyGreen(coin)) return 0; // sign + addr + tx
  const kind = statusVisual(coinStatus(coin, field)).kind;
  if (kind === "post-quantum") return 1; // this column only — not Fully PQ
  if (kind === "planned") return 2;
  if (kind === "vulnerable") return 3; // no-PQ
  return 4; // unchecked
}

function rowMatch(coin, search, filterValue) {
  const text = `${coin.name} ${coin.symbol}`.toLowerCase();
  if (!text.includes(search)) return false;
  if (filterValue === "all") return true;
  // Legacy URL/state values.
  if (filterValue === "post-quantum") return coinReadiness(coin) === "full";
  return coinReadiness(coin) === filterValue;
}

function marketCapCmp(a, b) {
  return (b.marketCapUsd ?? -1) - (a.marketCapUsd ?? -1);
}

function compareCoins(a, b, sortKey, sortDir) {
  const dir = sortDir === "asc" ? 1 : -1;
  const statusKeys = new Set(["signatures", "addresses", "transactions"]);

  // Primary key, then always market cap (high → low) as the stable secondary sort.
  let cmp = 0;
  if (statusKeys.has(sortKey)) {
    cmp =
      (statusColumnSortRank(a, sortKey) - statusColumnSortRank(b, sortKey)) *
      dir;
  } else if (sortKey === "coin") {
    cmp =
      String(a.name || "").localeCompare(String(b.name || ""), undefined, {
        sensitivity: "base",
      }) * dir;
  } else if (sortKey === "marketCap") {
    cmp = marketCapCmp(a, b) * (sortDir === "asc" ? -1 : 1);
  } else if (sortKey === "priceTrend") {
    const ap = priceChangePct(a);
    const bp = priceChangePct(b);
    if (ap == null && bp == null) cmp = 0;
    else if (ap == null) cmp = 1;
    else if (bp == null) cmp = -1;
    else cmp = (ap - bp) * dir;
  } else if (sortKey === "github") {
    const aFull = isFullyGreen(a) ? 0 : 1;
    const bFull = isFullyGreen(b) ? 0 : 1;
    if (aFull !== bFull) cmp = aFull - bFull;
    else cmp = ((a.githubUrl ? 1 : 0) - (b.githubUrl ? 1 : 0)) * dir;
  }

  if (cmp !== 0) return cmp;
  return marketCapCmp(a, b);
}

function getVisibleCoins() {
  const search = state.search.trim().toLowerCase();
  const filtered = state.coins.filter((coin) =>
    rowMatch(coin, search, state.filter)
  );
  filtered.sort((a, b) => compareCoins(a, b, state.sortKey, state.sortDir));
  return filtered;
}

function updateSortHeaders() {
  for (const th of document.querySelectorAll("th.sortable")) {
    const key = th.dataset.sort;
    const active = key === state.sortKey;
    th.classList.toggle("sorted", active);
    th.dataset.dir = active ? state.sortDir : "";
    th.setAttribute(
      "aria-sort",
      active ? (state.sortDir === "asc" ? "ascending" : "descending") : "none"
    );
    const labelEl = th.querySelector(".th-full") || th;
    const label = (labelEl.textContent || key).trim();
    th.setAttribute(
      "aria-label",
      active
        ? `Sort by ${label}, currently ${state.sortDir === "asc" ? "ascending" : "descending"}. Activate to reverse.`
        : `Sort by ${label}`
    );
    th.tabIndex = 0;
    let marker = th.querySelector(".sort-marker");
    if (active) {
      if (!marker) {
        marker = document.createElement("span");
        marker.className = "sort-marker";
        marker.setAttribute("aria-hidden", "true");
        th.appendChild(marker);
      }
      marker.textContent = state.sortDir === "asc" ? " ▲" : " ▼";
    } else {
      marker?.remove();
    }
  }
}

function pagerRangeText(from, to, total) {
  // Pad with NBSP so "1–100 of 800" stays the same width as "101–200 of 800".
  const raw = `${from}–${to} of ${total}`;
  const target = Math.max(raw.length, String(total).length * 2 + 8);
  const pad = Math.max(0, target - raw.length);
  const left = Math.floor(pad / 2);
  const right = pad - left;
  return `${"\u00A0".repeat(left)}${raw}${"\u00A0".repeat(right)}`;
}

function fillPager(pager, total, pageCount, idPrefix) {
  if (!pager) return;
  const safeCount = Math.max(1, pageCount);
  const from = total ? (state.page - 1) * PAGE_SIZE + 1 : 0;
  const to = total ? Math.min(state.page * PAGE_SIZE, total) : 0;
  const prevId = `${idPrefix}Prev`;
  const nextId = `${idPrefix}Next`;
  const rangeId = `${idPrefix}Range`;

  let prev = document.getElementById(prevId);
  let next = document.getElementById(nextId);
  let range = document.getElementById(rangeId);

  // Always keep Prev/Next (even when ≤100 coins). Build once; update in place.
  if (!prev || !next || !range || !pager.contains(prev)) {
    pager.innerHTML = `
      <button type="button" id="${prevId}">Prev</button>
      <span class="meta pager-range" id="${rangeId}"></span>
      <button type="button" id="${nextId}">Next</button>
    `;
    prev = document.getElementById(prevId);
    next = document.getElementById(nextId);
    range = document.getElementById(rangeId);
    prev?.addEventListener("click", () => {
      state.page -= 1;
      render();
    });
    next?.addEventListener("click", () => {
      state.page += 1;
      render();
    });
  }

  prev.disabled = state.page <= 1;
  next.disabled = state.page >= safeCount;
  range.textContent = total
    ? pagerRangeText(from, to, total)
    : "No coins match";
}

function renderPager(total, pageCount) {
  fillPager(document.getElementById("pagerTop"), total, pageCount, "top");
  fillPager(document.getElementById("pagerBottom"), total, pageCount, "bottom");
}

function render() {
  const body = document.getElementById("coinsBody");
  // Clearing rows collapses height and the browser clamps scroll upward.
  const scrollY = window.scrollY;
  body.innerHTML = "";

  const visible = getVisibleCoins();
  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  if (state.page > pageCount) state.page = pageCount;
  if (state.page < 1) state.page = 1;

  const start = (state.page - 1) * PAGE_SIZE;
  const pageCoins = visible.slice(start, start + PAGE_SIZE);

  writeUrlState();
  updateSortHeaders();
  renderPager(visible.length, pageCount);

  for (const coin of pageCoins) {
    const tr = document.createElement("tr");
    const sigStatus = coinStatus(coin, "signatures");
    const addrStatus = coinStatus(coin, "addresses");
    const txStatus = coinStatus(coin, "transactions");
    const sig = statusVisual(sigStatus);
    const addr = statusVisual(addrStatus);
    const tx = statusVisual(txStatus);
    // Fully PQ: green cells (not blue); no special row background.
    if (isFullyGreen(coin)) {
      for (const cell of [sig, addr, tx]) {
        if (cell.kind === "post-quantum") cell.cls = "status-green";
      }
    }

    const logo = coinLogoPath(coin);
    const gh = coin.githubUrl;
    const ghDetail = githubDetail(coin);
    const buyMarkets = marketsFor(coin);
    const firstBuyUrl = buyMarkets.length ? exchangeUrl(buyMarkets[0]) : null;
    const nameDetail = coinNameDetail(coin);
    const sym = String(coin.symbol || "").toUpperCase();
    const symKey = coinKey(coin);
    const nameLabel = escapeAttr(`${nameDetail.result}. ${nameDetail.why}`);
    const nameData = escapeAttr(JSON.stringify(nameDetail));
    const capText = formatCap(coin.marketCapUsd);
    const capTdAttrs =
      capText === "—"
        ? ""
        : firstBuyUrl
          ? ` class="detail-trigger market-buy" data-buy-url="${escapeAttr(firstBuyUrl)}" data-detail-kind="markets" data-symbol="${escapeAttr(symKey)}" role="link" tabindex="0" aria-label="${escapeAttr(`${coin.name} market cap`)}"`
          : ` class="detail-trigger market-buy" data-detail-kind="markets" data-symbol="${escapeAttr(symKey)}" tabindex="0" aria-label="${escapeAttr(`${coin.name} market cap`)}"`;
    const trend = priceTrend(coin);
    const trendDetail = priceTrendDetail(coin);
    const trendLabel = escapeAttr(`${trendDetail.result}. ${trendDetail.why || ""}`);
    const trendData = escapeAttr(JSON.stringify(trendDetail));
    const ghTdAttrs = gh
      ? ` class="github-cell detail-trigger" data-detail='${escapeAttr(JSON.stringify(ghDetail))}' tabindex="0" aria-label="${escapeAttr(`${ghDetail.result}. ${ghDetail.why}`)}"`
      : ` class="github-cell"`;
    tr.innerHTML = `
      <td class="detail-trigger" data-detail='${nameData}' tabindex="0" aria-label="${nameLabel}">
        <span class="coin-cell">
          <img class="logo" src="${escapeAttr(logo)}" alt="" width="24" height="24" loading="lazy" decoding="async">
          <span class="coin-name">${dualText(coin.name, sym)}</span>
        </span>
      </td>
      <td${capTdAttrs}>${
        capText === "—"
          ? `<span class="cell-na" aria-label="No market cap">—</span>`
          : `<span class="market-cap">${capText}</span>`
      }</td>
      <td class="detail-trigger" data-detail-kind="status" data-symbol="${escapeAttr(symKey)}" data-field="signatures" tabindex="0" aria-label="${escapeAttr(statusAriaLabel("Signatures", sigStatus))}"><span class="status ${sig.cls}">${dualText(sig.text, sig.short)}</span></td>
      <td class="detail-trigger" data-detail-kind="status" data-symbol="${escapeAttr(symKey)}" data-field="addresses" tabindex="0" aria-label="${escapeAttr(statusAriaLabel("Addresses", addrStatus))}"><span class="status ${addr.cls}">${dualText(addr.text, addr.short)}</span></td>
      <td class="detail-trigger" data-detail-kind="status" data-symbol="${escapeAttr(symKey)}" data-field="transactions" tabindex="0" aria-label="${escapeAttr(statusAriaLabel("Transactions", txStatus))}"><span class="status ${tx.cls}">${dualText(tx.text, tx.short)}</span></td>
      <td class="trend-cell detail-trigger" data-detail='${trendData}' tabindex="0" aria-label="${trendLabel}"><span class="price-trend ${trend.cls}">${trend.arrow}</span></td>
      <td${ghTdAttrs}>${
        gh
          ? `<span class="repo-star">★</span>`
          : `<span class="cell-na" aria-label="No GitHub link">—</span>`
      }</td>
    `;
    body.appendChild(tr);
  }

  window.scrollTo(0, scrollY);
}

const TIP_SHOW_MS = 220;
const TIP_MOVE_CANCEL_PX = 12;
let tipTimer = null;
let tipAnchor = null;
let tipFrozen = false;
let tipPoint = { x: 0, y: 0 };
let tipPress = null; // { id, el, x, y, detail }
let tipScrollLocked = false;
let scrollLockY = 0;

function parseDetail(el) {
  const raw = el?.getAttribute("data-detail");
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const STATUS_FIELD_LABEL = {
  signatures: "Signatures",
  addresses: "Addresses",
  transactions: "Transactions",
};

async function resolveDetail(el) {
  if (!el) return null;
  const kind = el.getAttribute("data-detail-kind");
  const symbol = el.getAttribute("data-symbol");
  if (kind === "status") {
    await ensureAi();
    const coin = findCoin(symbol);
    if (!coin) return null;
    const field = el.getAttribute("data-field");
    const label = STATUS_FIELD_LABEL[field] || field || "Status";
    return statusDetail(label, coinStatus(coin, field));
  }
  if (kind === "markets") {
    await ensureMarkets();
    const coin = findCoin(symbol);
    if (!coin) return null;
    return marketsDetail(coin);
  }
  return parseDetail(el);
}

function isCoarsePointer() {
  return window.matchMedia("(hover: none), (pointer: coarse)").matches;
}

function lockScroll() {
  if (tipScrollLocked) return;
  tipScrollLocked = true;
  scrollLockY = window.scrollY;
  document.documentElement.classList.add("tip-scroll-lock");
  document.body.classList.add("tip-scroll-lock");
  document.body.style.top = `-${scrollLockY}px`;
}

function unlockScroll() {
  if (!tipScrollLocked) return;
  tipScrollLocked = false;
  document.documentElement.classList.remove("tip-scroll-lock");
  document.body.classList.remove("tip-scroll-lock");
  document.body.style.top = "";
  window.scrollTo(0, scrollLockY);
}

function tipEls() {
  return {
    tip: document.getElementById("tip"),
    backdrop: document.getElementById("tipBackdrop"),
  };
}

function placeTip(tip, clientX, clientY) {
  tip.hidden = false;
  const pad = 12;
  const rect = tip.getBoundingClientRect();
  let left = clientX + pad;
  let top = clientY + pad;
  if (left + rect.width > window.innerWidth - 8) {
    left = clientX - rect.width - pad;
  }
  if (top + rect.height > window.innerHeight - 8) {
    top = clientY - rect.height - pad;
  }
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${Math.max(8, top)}px`;
}

function showFloatingTip(el, detail, clientX, clientY) {
  const { tip, backdrop } = tipEls();
  if (!tip || !detail) return;
  tipAnchor = el;
  tipPoint = { x: clientX, y: clientY };
  tipFrozen = false;
  tip.classList.remove("is-frozen");
  tip.setAttribute("role", "tooltip");
  tip.innerHTML = detailHtml(detail);
  if (backdrop) backdrop.hidden = true;
  placeTip(tip, clientX, clientY);
  // Mobile: freeze page scroll under the tip while pressing.
  if (isCoarsePointer()) lockScroll();
}

function ensureTipCloseButton(tip) {
  if (tip.querySelector(".tip-close")) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "tip-close";
  btn.setAttribute("aria-label", "Close details");
  btn.textContent = "x";
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    hideTip();
  });
  tip.prepend(btn);
}

function freezeTip(el, detail, clientX, clientY) {
  const { tip, backdrop } = tipEls();
  if (!tip || !detail) return;
  const wasVisible = !tip.hidden && tipAnchor === el;
  tipAnchor = el;
  tipFrozen = true;
  tip.classList.add("is-frozen");
  tip.setAttribute("role", "dialog");
  tip.setAttribute("aria-modal", "true");
  if (!wasVisible) {
    tip.innerHTML = detailHtml(detail);
    placeTip(tip, clientX, clientY);
  }
  ensureTipCloseButton(tip);
  if (backdrop) backdrop.hidden = false;
  tip.hidden = false;
  lockScroll();
}

function hideTip() {
  clearTimeout(tipTimer);
  tipTimer = null;
  tipPress = null;
  const { tip, backdrop } = tipEls();
  const wasOpen = tip && !tip.hidden;
  tipAnchor = null;
  tipFrozen = false;
  if (backdrop) backdrop.hidden = true;
  if (tip) {
    tip.hidden = true;
    tip.classList.remove("is-frozen");
    tip.removeAttribute("aria-modal");
    tip.setAttribute("role", "tooltip");
    tip.innerHTML = "";
  }
  if (wasOpen) unlockScroll();
}

function openDetailDialog(detail) {
  const dialog = document.getElementById("detailDialog");
  const body = document.getElementById("detailDialogBody");
  const title = document.getElementById("detailDialogTitle");
  if (!dialog || !body || !detail) return;
  hideTip();
  if (title) title.textContent = detail.title || "Details";
  body.innerHTML = detailHtml(detail);
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}

function closeDetailDialog() {
  const dialog = document.getElementById("detailDialog");
  if (!dialog) return;
  if (typeof dialog.close === "function") dialog.close();
  else dialog.removeAttribute("open");
}

/** Tip target for a pointer event: the trigger itself, or the one inside the same table cell. */
function detailTriggerFromEvent(target) {
  if (!target?.closest) return null;
  const direct = target.closest(".detail-trigger");
  if (direct) return direct;
  const td = target.closest("#coinsTable td");
  if (!td) return null;
  return td.querySelector(".detail-trigger");
}

function bindDetails() {
  const tip = document.getElementById("tip");
  const backdrop = document.getElementById("tipBackdrop");
  const dialog = document.getElementById("detailDialog");
  const closeBtn = document.getElementById("detailDialogClose");

  // Desktop hover: delay, then floating tip (whole cell, not only text).
  document.addEventListener("pointerover", (e) => {
    // Pull markets on first market-cap hover (buy links after load).
    const hoverTrigger = detailTriggerFromEvent(e.target);
    if (hoverTrigger?.getAttribute("data-detail-kind") === "markets") ensureMarkets();
    if (tipFrozen || isCoarsePointer()) return;
    if (e.pointerType === "touch" || e.pointerType === "pen") return;
    const el = detailTriggerFromEvent(e.target);
    if (!el) return;
    if (el === tipAnchor) return;
    tipAnchor = el;
    tipPoint = { x: e.clientX, y: e.clientY };
    clearTimeout(tipTimer);
    const detailPromise = resolveDetail(el);
    tipTimer = setTimeout(async () => {
      if (tipFrozen || tipAnchor !== el) return;
      const detail = await detailPromise;
      if (!detail || tipFrozen || tipAnchor !== el) return;
      showFloatingTip(el, detail, tipPoint.x, tipPoint.y);
    }, TIP_SHOW_MS);
  });

  document.addEventListener("pointermove", (e) => {
    if (tipFrozen) return;
    // Mobile press: cancel pending tip if finger drifts (user is scrolling).
    if (tipPress && e.pointerId === tipPress.id) {
      const dx = e.clientX - tipPress.x;
      const dy = e.clientY - tipPress.y;
      if (Math.hypot(dx, dy) > TIP_MOVE_CANCEL_PX) {
        clearTimeout(tipTimer);
        tipTimer = null;
        tipPress = null;
        if (tip && !tip.hidden && !tipFrozen) hideTip();
      }
      return;
    }
    if (isCoarsePointer() || !tip || tip.hidden) return;
    const el = detailTriggerFromEvent(e.target);
    if (!el || el !== tipAnchor) return;
    tipPoint = { x: e.clientX, y: e.clientY };
    placeTip(tip, e.clientX, e.clientY);
  });

  document.addEventListener("pointerout", (e) => {
    if (tipFrozen || isCoarsePointer()) return;
    const el = detailTriggerFromEvent(e.target);
    if (!el || el !== tipAnchor) return;
    const next = detailTriggerFromEvent(e.relatedTarget);
    if (next === el) return;
    hideTip();
  });

  // Mobile: press → sleep → tip; release → freeze as modal. Lock scroll under tip.
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (tipFrozen) return;
      if (e.pointerType !== "touch" && e.pointerType !== "pen" && !isCoarsePointer()) {
        return;
      }
      const el = detailTriggerFromEvent(e.target);
      if (!el) return;
      const detailPromise = resolveDetail(el);
      tipPress = {
        id: e.pointerId,
        el,
        x: e.clientX,
        y: e.clientY,
        detailPromise,
      };
      tipAnchor = el;
      tipPoint = { x: e.clientX, y: e.clientY };
      clearTimeout(tipTimer);
      tipTimer = setTimeout(async () => {
        if (!tipPress || tipPress.el !== el || tipFrozen) return;
        const detail = await detailPromise;
        if (!detail || !tipPress || tipPress.el !== el || tipFrozen) return;
        tipPress.detail = detail;
        showFloatingTip(el, detail, tipPress.x, tipPress.y);
      }, TIP_SHOW_MS);
    },
    { passive: true }
  );

  document.addEventListener(
    "pointerup",
    async (e) => {
      if (!tipPress || e.pointerId !== tipPress.id) return;
      const press = tipPress;
      tipPress = null;
      clearTimeout(tipTimer);
      tipTimer = null;
      const detail = press.detail || (await press.detailPromise);
      if (!detail) return;
      freezeTip(press.el, detail, press.x, press.y);
      e.preventDefault();
    },
    { passive: false }
  );

  document.addEventListener("pointercancel", (e) => {
    if (!tipPress || e.pointerId !== tipPress.id) return;
    tipPress = null;
    if (!tipFrozen) hideTip();
  });

  // Desktop click: freeze tip as modal; do not activate the underlying control.
  document.addEventListener(
    "click",
    (e) => {
      if (e.target.closest?.("#tip")) return;
      if (e.target === backdrop) return;

      if (tipFrozen) {
        if (!e.target.closest?.("#tip")) hideTip();
        return;
      }

      const el = detailTriggerFromEvent(e.target);
      if (!el) return;
      if (isCoarsePointer() || e.pointerType === "touch" || e.pointerType === "pen") {
        // Mobile click after pointerup freeze — swallow activation.
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      resolveDetail(el).then((detail) => {
        if (!detail) return;
        freezeTip(el, detail, tipPoint.x || e.clientX, tipPoint.y || e.clientY);
      });
    },
    true
  );

  backdrop?.addEventListener("click", (e) => {
    e.preventDefault();
    hideTip();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (tipFrozen || (tip && !tip.hidden)) hideTip();
  });

  closeBtn?.addEventListener("click", closeDetailDialog);
  dialog?.addEventListener("click", (e) => {
    if (e.target === dialog) closeDetailDialog();
  });

  document.addEventListener(
    "scroll",
    () => {
      // Ignore scroll lock bookkeeping; only dismiss free-moving desktop tips.
      if (tipFrozen || tipScrollLocked) return;
      if (tip && !tip.hidden) hideTip();
    },
    true
  );
}

function bindMarketBuyClicks() {
  document.addEventListener("click", (e) => {
    const el = e.target.closest?.(".market-buy[data-buy-url]");
    if (!el) return;
    const url = el.getAttribute("data-buy-url");
    if (!url) return;
    e.preventDefault();
    window.open(url, "_blank", "noopener,noreferrer");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const el = e.target.closest?.(".market-buy[data-buy-url]");
    if (!el) return;
    const url = el.getAttribute("data-buy-url");
    if (!url) return;
    e.preventDefault();
    window.open(url, "_blank", "noopener,noreferrer");
  });
}

function setSort(key) {
  if (state.sortKey === key) {
    state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
  } else {
    state.sortKey = key;
    state.sortDir = defaultSortDir(key);
  }
  state.page = 1;
  render();
}

function formatPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return `${n.toFixed(n >= 10 ? 1 : 2)}%`;
}

function donutSlicePath(cx, cy, rOuter, rInner, startPct, endPct) {
  const span = Math.min(100, Math.max(0, endPct - startPct));
  if (span <= 0) return "";
  const toRad = (pct) => ((pct / 100) * 360 - 90) * (Math.PI / 180);
  const pt = (r, pct) => {
    const a = toRad(pct);
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };
  const large = span > 50 ? 1 : 0;
  const [ox1, oy1] = pt(rOuter, startPct);
  const [ox2, oy2] = pt(rOuter, endPct);
  if (span >= 99.999) {
    if (rInner <= 0) {
      return [
        `M ${cx} ${cy - rOuter}`,
        `A ${rOuter} ${rOuter} 0 1 1 ${cx - 0.001} ${cy - rOuter}`,
        "Z",
      ].join(" ");
    }
    return [
      `M ${cx} ${cy - rOuter}`,
      `A ${rOuter} ${rOuter} 0 1 1 ${cx - 0.001} ${cy - rOuter}`,
      `L ${cx - 0.001} ${cy - rInner}`,
      `A ${rInner} ${rInner} 0 1 0 ${cx} ${cy - rInner}`,
      "Z",
    ].join(" ");
  }
  if (rInner <= 0) {
    return [`M ${cx} ${cy}`, `L ${ox1} ${oy1}`, `A ${rOuter} ${rOuter} 0 ${large} 1 ${ox2} ${oy2}`, "Z"].join(" ");
  }
  const [ix2, iy2] = pt(rInner, endPct);
  const [ix1, iy1] = pt(rInner, startPct);
  return [
    `M ${ox1} ${oy1}`,
    `A ${rOuter} ${rOuter} 0 ${large} 1 ${ox2} ${oy2}`,
    `L ${ix2} ${iy2}`,
    `A ${rInner} ${rInner} 0 ${large} 0 ${ix1} ${iy1}`,
    "Z",
  ].join(" ");
}

function renderCapDistribution(stats) {
  const headerPie = document.getElementById("capPie");
  const footerPie = document.getElementById("capPieFooter");
  const wrap = document.getElementById("capPieFooterWrap");
  const readoutSwatch = document.getElementById("capPieReadoutSwatch");
  const readoutPct = document.getElementById("capPieReadoutPct");
  const readoutLabel = document.getElementById("capPieReadoutLabel");
  const section = document.querySelector(".cap-dist");
  const list = document.getElementById("capPieLegend");
  if (!stats) return;

  const slices = [
    { key: "green", label: "Fully post-quantum", color: "#22c55e", pct: Number(stats.greenPct) || 0 },
    { key: "blue", label: "Partially post-quantum", color: "#3b82f6", pct: Number(stats.bluePct) || 0 },
    { key: "yellow", label: "Planned", color: "#eab308", pct: Number(stats.yellowPct) || 0 },
    { key: "red", label: "Totally vulnerable", color: "#ef4444", pct: Number(stats.redPct) || 0 },
    { key: "other", label: "No data", color: "#64748b", pct: Number(stats.otherPct) || 0 },
  ].filter((s) => s.pct > 0);

  if (!slices.length) {
    if (section) section.hidden = true;
    return;
  }

  let cursor = 0;
  const stops = [];
  const ranged = slices.map((slice) => {
    const start = cursor;
    cursor += slice.pct;
    stops.push(`${slice.color} ${start}% ${cursor}%`);
    return { ...slice, start, end: cursor };
  });
  if (cursor < 99.9) {
    stops.push(`#334155 ${cursor}% 100%`);
  }
  const gradient = `conic-gradient(${stops.join(", ")})`;
  const label = `Capitalization distribution: ${slices
    .map((s) => `${s.label} ${formatPct(s.pct)}`)
    .join(", ")}`;

  if (headerPie) {
    headerPie.style.background = gradient;
    headerPie.setAttribute("aria-label", label);
  }

  function setHotKey(key) {
    footerPie?.querySelectorAll(".cap-slice").forEach((el) => {
      el.classList.toggle("is-hot", Boolean(key) && el.dataset.key === key);
    });
    list?.querySelectorAll("[data-key]").forEach((el) => {
      el.classList.toggle("is-hot", Boolean(key) && el.dataset.key === key);
    });
  }

  function showTotal() {
    wrap?.classList.add("is-active");
    wrap?.classList.remove("is-slice");
    setHotKey(null);
    if (readoutSwatch) readoutSwatch.style.background = "#64748b";
    if (readoutPct) readoutPct.textContent = "100%";
    if (readoutLabel) readoutLabel.textContent = "MarketCap";
  }

  function showSlice(key) {
    const slice = ranged.find((s) => s.key === key);
    if (!slice) return;
    wrap?.classList.add("is-active", "is-slice");
    setHotKey(slice.key);
    if (readoutSwatch) readoutSwatch.style.background = slice.color;
    if (readoutPct) readoutPct.textContent = formatPct(slice.pct);
    if (readoutLabel) readoutLabel.textContent = slice.label;
  }

  function clearReadout() {
    wrap?.classList.remove("is-active", "is-slice");
    setHotKey(null);
  }

  if (footerPie) {
    const cx = 50;
    const cy = 50;
    const rOuter = 48;
    const rInner = 0;
    footerPie.setAttribute("aria-label", label);
    footerPie.innerHTML = ranged
      .map((s) => {
        const d = donutSlicePath(cx, cy, rOuter, rInner, s.start, s.end);
        if (!d) return "";
        return `<path class="cap-slice" data-key="${escapeHtml(s.key)}" d="${d}" fill="${escapeHtml(s.color)}" tabindex="0" role="button" aria-label="${escapeHtml(s.label)} ${escapeHtml(formatPct(s.pct))}"></path>`;
      })
      .join("");

    footerPie.querySelectorAll(".cap-slice").forEach((el) => {
      const key = el.dataset.key;
      el.addEventListener("pointerenter", () => showSlice(key));
      el.addEventListener("focus", () => showSlice(key));
      el.addEventListener("pointerleave", () => {
        if (document.activeElement !== el && section?.matches(":hover")) showTotal();
        else if (document.activeElement !== el) clearReadout();
      });
      el.addEventListener("blur", () => {
        if (section?.matches(":hover")) showTotal();
        else clearReadout();
      });
    });
  }

  if (list) {
    list.innerHTML = ranged
      .map(
        (s) =>
          `<li data-key="${escapeHtml(s.key)}" tabindex="0"><span class="legend-swatch" style="background:${escapeHtml(s.color)}" aria-hidden="true"></span><span>${escapeHtml(s.label)}</span><span class="cap-pct">${escapeHtml(formatPct(s.pct))}</span></li>`
      )
      .join("");
    list.querySelectorAll("[data-key]").forEach((el) => {
      const key = el.dataset.key;
      el.addEventListener("pointerenter", () => showSlice(key));
      el.addEventListener("focus", () => showSlice(key));
      el.addEventListener("pointerleave", () => {
        if (document.activeElement !== el && section?.matches(":hover")) showTotal();
        else if (document.activeElement !== el) clearReadout();
      });
      el.addEventListener("blur", () => {
        if (section?.matches(":hover")) showTotal();
        else clearReadout();
      });
    });
  }

  if (section) {
    section.addEventListener("pointerenter", () => showTotal());
    section.addEventListener("pointerleave", () => clearReadout());
    section.hidden = false;
  }
  clearReadout();
}

async function main() {
  readUrlState();

  const [coinsRes, exRes, statsRes] = await Promise.all([
    fetch(assetUrl("data/coins.json")),
    fetch(assetUrl("data/exchanges.json")),
    fetch(assetUrl("data/stats.json")),
  ]);
  if (!coinsRes.ok) throw new Error(`HTTP ${coinsRes.status} for data/coins.json`);

  const coins = await coinsRes.json();
  state.exchanges = exRes.ok ? await exRes.json() : {};
  state.coins = Array.isArray(coins) ? coins : [];

  if (statsRes.ok) {
    try {
      renderCapDistribution(await statsRes.json());
    } catch {
      /* optional */
    }
  }

  const searchInput = document.getElementById("searchInput");
  const statusFilter = document.getElementById("statusFilter");
  searchInput.addEventListener("input", () => {
    state.search = searchInput.value;
    state.page = 1;
    render();
  });
  statusFilter?.addEventListener("change", () => {
    state.filter = statusFilter.value;
    state.page = 1;
    render();
  });

  for (const th of document.querySelectorAll("th.sortable")) {
    th.addEventListener("click", () => setSort(th.dataset.sort));
    th.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      setSort(th.dataset.sort);
    });
  }

  window.addEventListener("popstate", () => {
    readUrlState();
    render();
  });

  document.getElementById("brandPieLink")?.addEventListener("click", (e) => {
    e.preventDefault();
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
  });

  bindDetails();
  bindMarketBuyClicks();
  render();
}

main().catch((err) => {
  const pager = document.getElementById("pagerBottom") || document.getElementById("pagerTop");
  if (pager) pager.textContent = `Failed to load data: ${err.message}`;
  console.error(err);
});
