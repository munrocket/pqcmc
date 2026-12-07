#!/usr/bin/env node
/**
 * Post update.mjs hook:
 * 1. Refresh sitemap.xml (lastmod = today / stats.generatedAt)
 * 2. Notify IndexNow (Bing / Yandex / others) that https://pqcmc.com/ changed
 *
 * Usage:
 *   node scripts/before-deploy.mjs
 *   node scripts/before-deploy.mjs --no-indexnow
 *
 * Key: INDEXNOW_KEY env, or contents of root indexnow.txt
 * Ownership file is always https://pqcmc.com/indexnow.txt (keyLocation).
 */
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fileExists, readJson } from "./utils/io.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const SITE_HOST = "pqcmc.com";
const SITE_ORIGIN = `https://${SITE_HOST}`;
const SITEMAP_PATH = path.join(root, "sitemap.xml");
const STATS_PATH = path.join(root, "data", "stats.json");
const KEY_FILE = path.join(root, "indexnow.txt");
const KEY_LOCATION = `${SITE_ORIGIN}/indexnow.txt`;
const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";

function parseArgs(argv) {
  return {
    noIndexNow: argv.includes("--no-indexnow"),
  };
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function dateOnly(value) {
  if (!value) return new Date().toISOString().slice(0, 10);
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function assertKey(key) {
  if (!/^[A-Za-z0-9-]{8,128}$/.test(key)) {
    throw new Error("IndexNow key must be 8–128 chars [A-Za-z0-9-]");
  }
  return key;
}

async function ensureIndexNowKey() {
  const fromEnv = String(process.env.INDEXNOW_KEY || "").trim();
  if (fromEnv) {
    const key = assertKey(fromEnv);
    await writeFile(KEY_FILE, `${key}\n`, "utf8");
    return key;
  }

  if (await fileExists(KEY_FILE)) {
    const key = assertKey((await readFile(KEY_FILE, "utf8")).trim());
    return key;
  }

  const key = assertKey(randomUUID().replace(/-/g, ""));
  await writeFile(KEY_FILE, `${key}\n`, "utf8");
  console.log("[before-deploy] created indexnow.txt");
  return key;
}

async function writeSitemap(lastmod) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${escapeXml(`${SITE_ORIGIN}/`)}</loc>
    <lastmod>${escapeXml(lastmod)}</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>
`;
  await writeFile(SITEMAP_PATH, xml, "utf8");
  console.log(`[before-deploy] wrote sitemap.xml lastmod=${lastmod}`);
}

async function submitIndexNow(key) {
  const urlList = [`${SITE_ORIGIN}/`, `${SITE_ORIGIN}/sitemap.xml`];
  const body = {
    host: SITE_HOST,
    key,
    keyLocation: KEY_LOCATION,
    urlList,
  };

  const res = await fetch(INDEXNOW_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  const text = await res.text().catch(() => "");
  if (res.status === 200 || res.status === 202) {
    console.log(
      `[before-deploy] IndexNow ${res.status} ok (${urlList.length} urls)`
    );
    return;
  }
  throw new Error(
    `IndexNow HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`
  );
}

export async function runBeforeDeploy({ noIndexNow = false } = {}) {
  const stats = (await fileExists(STATS_PATH))
    ? await readJson(STATS_PATH, null)
    : null;
  const lastmod = dateOnly(stats?.generatedAt);
  await writeSitemap(lastmod);

  if (noIndexNow) {
    console.log("[before-deploy] skipped IndexNow (--no-indexnow)");
    return { lastmod, indexNow: false };
  }

  const key = await ensureIndexNowKey();
  try {
    await submitIndexNow(key);
  } catch (err) {
    // Key file may not be live on the CDN yet on first run — don't fail the data update.
    console.warn(`[before-deploy] IndexNow warn: ${err.message}`);
  }
  return { lastmod, indexNow: true, key };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await runBeforeDeploy(args);
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirect) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
