import { createHash } from "node:crypto";
import { buildCacheKey, getCachedResponse, cacheResponse } from "@/lib/db/repos/responseCacheRepo.js";

const KEY_HEADER = "x-9r-cache";

function cacheScope({ endpoint, apiKey, authorization }) {
  const identity = apiKey || authorization || "local";
  const digest = createHash("sha256").update(identity).digest("hex");
  return `${endpoint || "/v1/chat/completions"}\0${digest}`;
}

export function isResponseCacheEligible({ body, enabled, header }) {
  const directive = typeof header === "string" ? header.trim().toLowerCase() : "";
  if (directive === "false") return false;
  if (body?.stream !== false) return false;
  return directive === "true" || enabled === true;
}

export async function lookupResponseCache({ body, enabled, header, endpoint, apiKey, authorization }) {
  if (!isResponseCacheEligible({ body, enabled, header })) return { status: "bypass", key: null, cached: null };
  const scope = cacheScope({ endpoint, apiKey, authorization });
  const key = buildCacheKey(body, scope);
  try {
    return { status: "miss", key, cached: await getCachedResponse(key) };
  } catch {
    // An unavailable cache must not fail an otherwise healthy chat request.
    return { status: "miss", key, cached: null };
  }
}

export async function storeResponseCache({ key, response, provider = "", model = "", ttlMs = 300000 }) {
  if (!key || !response?.ok || !Number.isFinite(ttlMs) || ttlMs <= 0) return;
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) return;
  try {
    const body = await response.clone().text();
    await cacheResponse({ key, provider, model, body, status: response.status, headers: response.headers, ttlMs });
  } catch {
    // Cache writes are best-effort; the user response has already been produced.
  }
}

export function setResponseCacheHeader(response, status) {
  if (!(response instanceof Response)) return response;
  const headers = new Headers(response.headers);
  headers.set(KEY_HEADER, status || "bypass");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function createCachedResponse(cached) {
  const headers = new Headers(cached.headers || {});
  headers.set(KEY_HEADER, "hit");
  return new Response(cached.body, { status: cached.status || 200, headers });
}
