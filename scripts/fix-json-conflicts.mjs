#!/usr/bin/env node
/**
 * Strip nested git conflict markers from data/*.json and keep the best parseable side.
 * Usage: node scripts/fix-json-conflicts.mjs
 */
import { readFile, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.join(root, "data");

function dateOnly(value) {
  if (!value) return null;
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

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

function normalizeSource(value) {
  const s = String(value || "");
  if (s === "top300" || s === "top800") return "top800";
  if (s === "forced") return "forced";
  return s || "top800";
}

function orderCoinRow(row, aiEntry) {
  const out = {
    symbol: row.symbol,
    name: row.name,
  };
  if (row.cmcSlug) out.cmcSlug = String(row.cmcSlug);
  if (row.coingeckoId) out.coingeckoId = String(row.coingeckoId);
  if (row.githubUrl) out.githubUrl = row.githubUrl;
  if (row.githubCheckedAt) out.githubCheckedAt = dateOnly(row.githubCheckedAt);
  out.marketCapUsd = roundUsd(row.marketCapUsd, { money: true });
  const price = roundUsd(row.priceUsd);
  if (price != null) out.priceUsd = price;
  const baseline = roundUsd(row.priceBaselineUsd);
  if (baseline != null) out.priceBaselineUsd = baseline;
  out.signatures = statusLean(aiEntry?.signatures ?? row.signatures);
  out.addresses = statusLean(aiEntry?.addresses ?? row.addresses);
  out.transactions = statusLean(aiEntry?.transactions ?? row.transactions);
  out.lastCheckedAt = dateOnly(aiEntry?.lastCheckedAt ?? row.lastCheckedAt);
  out.source = normalizeSource(row.source);
  return out;
}

/** Extract every top-level JSON value from text after dropping conflict marker lines. */
function extractJsonValues(text) {
  const cleaned = text
    .split("\n")
    .filter(
      (line) =>
        !line.startsWith("<<<<<<<") &&
        !line.startsWith("=======") &&
        !line.startsWith(">>>>>>>")
    )
    .join("\n");

  const values = [];
  let i = 0;
  while (i < cleaned.length) {
    while (i < cleaned.length && /\s/.test(cleaned[i])) i += 1;
    if (i >= cleaned.length) break;
    const startChar = cleaned[i];
    if (startChar !== "{" && startChar !== "[") {
      i += 1;
      continue;
    }
    const open = startChar;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = i; j < cleaned.length; j += 1) {
      const c = cleaned[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') {
        inStr = true;
        continue;
      }
      if (c === open) depth += 1;
      else if (c === close) {
        depth -= 1;
        if (depth === 0) {
          end = j + 1;
          break;
        }
      }
    }
    if (end < 0) break;
    const slice = cleaned.slice(i, end);
    try {
      values.push(JSON.parse(slice));
    } catch {
      /* skip */
    }
    i = end;
  }
  return values;
}

function scoreValue(name, value) {
  if (name === "coins.json" && Array.isArray(value)) {
    const planned = value.filter((c) =>
      ["signatures", "addresses", "transactions"].some((f) =>
        /^\d{4}-\d{2}-\d{2}/.test(c?.[f])
      )
    ).length;
    return value.length * 1000 + planned;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.keys(value).length;
  }
  if (Array.isArray(value)) return value.length;
  return 0;
}

function pickBest(name, values) {
  if (!values.length) return null;
  return values.reduce((best, cur) =>
    scoreValue(name, cur) >= scoreValue(name, best) ? cur : best
  );
}

async function main() {
  const files = (await readdir(dataDir)).filter((f) => f.endsWith(".json"));
  const parsed = {};

  for (const name of files) {
    const full = path.join(dataDir, name);
    const text = await readFile(full, "utf8");
    if (!text.includes("<<<<<<<")) {
      try {
        parsed[name] = JSON.parse(text);
        console.log(`[ok] ${name}`);
      } catch (err) {
        console.error(`[bad] ${name}: ${err.message}`);
      }
      continue;
    }
    const values = extractJsonValues(text);
    const best = pickBest(name, values);
    if (!best) {
      console.error(`[fail] ${name}: no parseable JSON in conflict`);
      process.exitCode = 1;
      continue;
    }
    parsed[name] = best;
    console.log(
      `[fixed] ${name}: chose among ${values.length} blobs (score=${scoreValue(name, best)})`
    );
  }

  // Rebuild lean coins from chosen coins + ai when both exist.
  if (parsed["coins.json"] && parsed["ai.json"]) {
    const ai = parsed["ai.json"];
    parsed["coins.json"] = parsed["coins.json"].map((row) => {
      const key = String(row.symbol || "").toLowerCase();
      return orderCoinRow(row, ai[key]);
    });
    const plannedFields = parsed["coins.json"].flatMap((c) =>
      ["signatures", "addresses", "transactions"].filter((f) =>
        /^\d{4}-\d{2}-\d{2}/.test(c[f])
      )
    ).length;
    console.log(`[coins] rebuilt lean rows; plannedFields=${plannedFields}`);
  }

  for (const [name, value] of Object.entries(parsed)) {
    if (!["coins.json", "ai.json", "markets.json", "stats.json", "sources.json"].includes(name)) {
      continue;
    }
    const full = path.join(dataDir, name);
    // Only rewrite files that had conflicts or coins (rebuilt).
    const original = await readFile(full, "utf8");
    if (!original.includes("<<<<<<<") && name !== "coins.json") continue;
    await writeFile(full, `${JSON.stringify(value, null, 2)}\n`);
    JSON.parse(await readFile(full, "utf8"));
    console.log(`[wrote] ${name}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
