import { createHash } from "node:crypto";
import { getAdapter } from "../driver.js";

const DEFAULT_TTL_MS = 300000;
let lastPruneAt = 0;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  const sorted = Object.create(null);
  for (const key of Object.keys(value).sort()) sorted[key] = canonical(value[key]);
  return sorted;
}

export function buildCacheKey(body, scope = "") {
  const { stream, ...parameters } = body;
  return createHash("sha256").update(JSON.stringify([scope, canonical(parameters)])).digest("hex");
}

export async function cacheResponse({ key, provider = "", model = "", body, status = 200, ttlMs = DEFAULT_TTL_MS, headers = {} }) {
  if (status < 200 || status >= 300 || !Number.isFinite(ttlMs) || ttlMs <= 0) return;
  JSON.parse(body);
  const db = await getAdapter();
  const now = Date.now();
  // Only representation metadata is reusable; never replay credentials/cookies or hop-by-hop headers.
  const contentType = new Headers(headers).get("content-type") || "application/json";
  db.run(
    `INSERT INTO responseCache(id, key, provider, model, cachedAt, ttlMs, responseHeaders, bodyHash, bodyJson, status, expiresAtMs, hitCount)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(key) DO UPDATE SET provider=excluded.provider, model=excluded.model,
       cachedAt=excluded.cachedAt, ttlMs=excluded.ttlMs, responseHeaders=excluded.responseHeaders,
       bodyHash=excluded.bodyHash, bodyJson=excluded.bodyJson, status=excluded.status,
       expiresAtMs=excluded.expiresAtMs, hitCount=0`,
    [key, key, provider, model, new Date(now).toISOString(), ttlMs,
      JSON.stringify({ "content-type": contentType }), createHash("sha256").update(body).digest("hex"), body, status, now + ttlMs]
  );
  if (now - lastPruneAt > 60000) {
    db.run("DELETE FROM responseCache WHERE expiresAtMs <= ?", [now]);
    lastPruneAt = now;
  }
}

export async function getCachedResponse(key) {
  const db = await getAdapter();
  const row = db.get("SELECT bodyJson, status, responseHeaders, provider, model FROM responseCache WHERE key = ? AND expiresAtMs > ?", [key, Date.now()]);
  if (!row || !row.bodyJson) return null;
  db.run("UPDATE responseCache SET hitCount = hitCount + 1 WHERE key = ?", [key]);
  return { body: row.bodyJson, status: row.status, headers: JSON.parse(row.responseHeaders || "{}"), provider: row.provider, model: row.model };
}

export async function invalidateCache(key) {
  const db = await getAdapter();
  db.run("DELETE FROM responseCache WHERE key = ?", [key]);
}

