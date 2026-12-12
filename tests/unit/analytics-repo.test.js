import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { createSqlJsAdapter } from "@/lib/db/adapters/sqljsAdapter.js";
import { TABLES, buildCreateTableSql } from "@/lib/db/schema.js";

const state = vi.hoisted(() => ({ db: null }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => state.db }));
import { recordAttempt, getAnalytics, getRoutingMetrics } from "@/lib/db/repos/analyticsRepo.js";
import { reserveRateLimit, recordTokenUsage, setCooldown, clearCooldown, getRateLimits, getModelAvailability } from "@/lib/db/repos/rateLimitRepo.js";
import { buildCacheKey, cacheResponse, getCachedResponse } from "@/lib/db/repos/responseCacheRepo.js";

let dir;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-analytics-"));
  state.db = await createSqlJsAdapter(path.join(dir, "test.sqlite"));
  for (const [name, def] of Object.entries(TABLES)) state.db.exec(buildCreateTableSql(name, def));
});
beforeEach(() => {
  for (const name of ["requestAttempts", "requestHourly", "rateLimitUsage", "rateLimitCooldowns", "providerConnections", "providerNodes", "responseCache"]) {
    state.db.exec(`DELETE FROM ${name}`);
  }
});
afterAll(() => { state.db?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const attempt = (extra) => recordAttempt({ requestId: "one", provider: "p", model: "m", outcome: "success", ttftMs: 100, durationMs: 1100, completionTokens: 10, ...extra });

describe("analytics persistence", () => {
  it("groups fallback attempts into one successful logical request and preserves trace order", async () => {
    await attempt({ ordinal: 1, outcome: "error", status: 429, ttftMs: null, durationMs: 20 });
    await attempt({ ordinal: 2 });
    await attempt({ requestId: "two", model: "other", durationMs: 2100, ttftMs: 300, completionTokens: 18 });
    const data = await getAnalytics();
    expect(data.summary).toMatchObject({ totalRequests: 2, totalAttempts: 3, successRate: 1, medianTtftMs: 100 });
    expect(data.models.find(row => row.model === "m")).toMatchObject({ requests: 2, successRate: 0.5, avgTtftMs: 100, p50LatencyMs: 20, p95LatencyMs: 1100 });
    expect(data.traces.find(trace => trace.requestId === "one").attempts.map(row => row.ordinal)).toEqual([1, 2]);
    expect(data.hourly.reduce((sum, bucket) => sum + bucket.requests, 0)).toBe(3);
    expect(data.hourly.reduce((sum, bucket) => sum + bucket.errors, 0)).toBe(1);
  });
  it("excludes cache hits and probes from upstream request metrics but uses probes for routing", async () => {
    await attempt({ requestId: "cached", kind: "cache", outcome: "cache_hit", durationMs: 0, ttftMs: null });
    await attempt({ requestId: "probe", kind: "probe", model: "fresh", ttftMs: 42 });
    const data = await getAnalytics();
    expect(data.summary).toMatchObject({ totalRequests: 1, totalAttempts: 0, successRate: 1, cacheHitRate: 1, medianTtftMs: null });
    expect(data.models).toEqual([]);
    expect((await getRoutingMetrics()).find(row => row.model === "fresh").avgTtftMs).toBe(42);
  });
  it("isolates identically named models from different providers and filters ranges", async () => {
    await attempt({ requestId: "p", provider: "p", durationMs: 200, ttftMs: 100 });
    await attempt({ requestId: "q", provider: "q", durationMs: 1000, ttftMs: 500 });
    await attempt({ requestId: "old", timestamp: new Date(Date.now() - 2 * 86400000).toISOString() });
    const data = await getAnalytics({ provider: "q" });
    expect(data.models).toMatchObject([{ provider: "q", avgLatencyMs: 1000 }]);
    expect((await getAnalytics()).summary.totalRequests).toBe(2);
  });
  it("labels raw provider IDs, preferring saved node names, and reconciles recorded token breakdowns", async () => {
    const timestamp = new Date(Date.now() - 60000).toISOString();
    state.db.run("INSERT INTO providerNodes(id,name,data,createdAt,updatedAt) VALUES(?,?,?,?,?)", ["custom-node", "Team inference", "{}", timestamp, timestamp]);
    await attempt({ requestId: "chain", ordinal: 2, provider: "custom-node", connectionId: "b", promptTokens: 20, completionTokens: 10, timestamp });
    await attempt({ requestId: "chain", ordinal: 1, provider: "openai", connectionId: "a", outcome: "error", status: 429, promptTokens: 3, completionTokens: 0, timestamp });
    await attempt({ requestId: "cached", kind: "cache", outcome: "cache_hit", promptTokens: 999, completionTokens: 999, timestamp });
    await attempt({ requestId: "probe", kind: "probe", promptTokens: 999, completionTokens: 999, timestamp });
    const data = await getAnalytics();
    expect(data.summary).toMatchObject({ totalRequests: 2, totalAttempts: 2, promptTokens: 23, completionTokens: 10, totalTokens: 33 });
    expect(data.tokens.hourly.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(33);
    expect(data.breakdowns.providers.find(row => row.provider === "custom-node")).toMatchObject({ providerName: "Team inference", promptTokens: 20, completionTokens: 10, totalTokens: 30 });
    expect(data.breakdowns.providers.find(row => row.provider === "openai").providerName).toBe("OpenAI");
    expect(data.breakdowns.connections.find(row => row.connectionId === "a")).toMatchObject({ provider: "openai", attempts: 1, errors: 1, totalTokens: 3 });
    expect(data.models.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(33);
    const chain = data.history.requests.find(row => row.requestId === "chain");
    expect(chain).toMatchObject({ provider: "custom-node", providerName: "Team inference", outcome: "success", attemptCount: 2, failedAttempts: 1, failoverCount: 1 });
    expect(chain.attempts.map(row => row.ordinal)).toEqual([1, 2]);
    expect(chain.attempts[0]).toMatchObject({ provider: "openai", providerName: "OpenAI", errorCategory: "rate_limit" });
    expect(data.traces).toEqual(data.history.requests);
    expect(data.providerOptions).toContainEqual({ id: "custom-node", name: "Team inference" });
  });
  it("matches any failed attempt but returns complete ordered failover chains and final outcomes", async () => {
    await attempt({ requestId: "recovered", ordinal: 1, provider: "p", connectionId: "first", outcome: "error", status: 503, errorSummary: "needle: temporary outage" });
    await attempt({ requestId: "recovered", ordinal: 2, provider: "q", connectionId: "second" });
    await attempt({ requestId: "failed", provider: "p", outcome: "error", status: 503 });
    const data = await getAnalytics({ provider: "p", connectionId: "first", q: "NEEDLE", outcome: "success", errorCategory: "upstream" });
    expect(data.history.total).toBe(1);
    expect(data.history.requests[0]).toMatchObject({ requestId: "recovered", provider: "q", outcome: "success", failoverCount: 1 });
    expect(data.traces[0].attempts.map(row => row.provider)).toEqual(["p", "q"]);
    expect((await getAnalytics({ outcome: "error" })).history.requests.map(row => row.requestId)).toEqual(["failed"]);
  });
  it("searches provider display names and treats wildcard and SQL punctuation literally", async () => {
    const timestamp = new Date().toISOString();
    state.db.run("INSERT INTO providerNodes(id,name,data,createdAt,updatedAt) VALUES(?,?,?,?,?)", ["node", "Research endpoint", "{}", timestamp, timestamp]);
    await attempt({ requestId: "plain", provider: "node" });
    await attempt({ requestId: "literal_%", errorSummary: "O'Reilly diagnostic" });
    expect((await getAnalytics({ q: "research" })).history.requests.map(row => row.requestId)).toEqual(["plain"]);
    expect((await getAnalytics({ q: "_%" })).history.requests.map(row => row.requestId)).toEqual(["literal_%"]);
    expect((await getAnalytics({ q: "O'Reilly" })).history.total).toBe(1);
    const noMatch = await getAnalytics({ q: "' OR 1=1 --" });
    expect(noMatch.history.total).toBe(0);
    expect(noMatch.summary.totalRequests).toBe(2);
  });
  it("paginates deterministically and bounds direct repository page and limit inputs", async () => {
    const timestamp = new Date(Date.now() - 1000).toISOString();
    for (const requestId of ["c", "a", "b"]) await attempt({ requestId, timestamp });
    const first = await getAnalytics({ page: 1, limit: 2 });
    const second = await getAnalytics({ page: 2, limit: 2 });
    expect(first.history).toMatchObject({ total: 3, page: 1, limit: 2, totalPages: 2 });
    expect(first.history.requests.map(row => row.requestId)).toEqual(["a", "b"]);
    expect(second.history.requests.map(row => row.requestId)).toEqual(["c"]);
    expect((await getAnalytics({ page: 5000, limit: 10000 })).history).toMatchObject({ page: 1000, limit: 100, requests: [] });
    expect((await getAnalytics({ page: -1, limit: -1 })).history).toMatchObject({ page: 1, limit: 50 });
  });
  it("categorizes failed attempts consistently across totals, hourly trends and trace details", async () => {
    const cases = [[429, null, "rate_limit"], [401, null, "authentication"], [504, null, "timeout"],
      [499, null, "cancelled"], [503, null, "upstream"], [400, null, "invalid_request"],
      [0, "fetch failed", "network"], [200, "unclassified failure", "other"]];
    for (const [status, errorSummary, category] of cases) await attempt({ requestId: category, outcome: "error", status, errorSummary });
    await attempt({ requestId: "successful", outcome: "success", status: 200, errorSummary: "timeout stale text" });
    const data = await getAnalytics();
    expect(data.errors.total).toBe(8);
    expect(data.errors.categories.every(row => row.count === 1)).toBe(true);
    expect(data.errors.hourly.reduce((sum, row) => sum + row.total, 0)).toBe(8);
    for (const [, , category] of cases) {
      expect(data.traces.find(row => row.requestId === category).attempts[0].errorCategory).toBe(category);
      expect(data.errors.hourly.reduce((sum, row) => sum + row[category], 0)).toBe(1);
    }
    expect(data.traces.find(row => row.requestId === "successful").attempts[0].errorCategory).toBeNull();
  });
  it("keeps history within the selected range and retained attempts without future timestamps", async () => {
    const now = Date.now();
    await attempt({ requestId: "recent", timestamp: new Date(now - 1000).toISOString() });
    await attempt({ requestId: "week", timestamp: new Date(now - 2 * 86400000).toISOString() });
    await attempt({ requestId: "month", timestamp: new Date(now - 10 * 86400000).toISOString() });
    await attempt({ requestId: "expired", timestamp: new Date(now - 31 * 86400000).toISOString() });
    await attempt({ requestId: "future", timestamp: new Date(now + 86400000).toISOString() });
    expect((await getAnalytics({ range: "24h" })).history.total).toBe(1);
    expect((await getAnalytics({ range: "7d" })).history.total).toBe(2);
    expect((await getAnalytics({ range: "30d" })).history.total).toBe(3);
  });
});

describe("response cache persistence", () => {
  it("keys all body parameters, nested object values and authorization scope", () => {
    const body = { model: "p/m", messages: [{ content: "hello", role: "user" }], temperature: 0, max_tokens: 5 };
    expect(buildCacheKey(body, "keyA")).toBe(buildCacheKey({ max_tokens: 5, temperature: 0, messages: [{ role: "user", content: "hello" }], model: "p/m" }, "keyA"));
    expect(buildCacheKey(body, "keyA")).not.toBe(buildCacheKey(body, "keyB"));
    expect(buildCacheKey(body)).not.toBe(buildCacheKey({ ...body, max_tokens: 6 }));
  });
  it("returns the full JSON response only until that entry's own expiry", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await cacheResponse({ key: "k", provider: "p", model: "m", body: '{"choices":[{"message":{"content":"answer"}}]}', headers: { "content-type": "application/json", "set-cookie": "private" }, ttlMs: 50 });
      expect(await getCachedResponse("k")).toMatchObject({ status: 200, provider: "p", body: '{"choices":[{"message":{"content":"answer"}}]}' });
      expect((await getCachedResponse("k")).headers).not.toHaveProperty("set-cookie");
      Date.now.mockReturnValue(now + 51);
      expect(await getCachedResponse("k")).toBeNull();
    } finally { vi.restoreAllMocks(); }
  });
});

describe("sliding-window budgets and cooldowns", () => {
  it("allows exactly the RPM budget, does not spend on denial, and resets at the window boundary", async () => {
    const args = { provider: "p", model: "m", connectionId: "c", budgets: { "p/m": { rpm: 2 } }, now: Date.now() };
    expect((await reserveRateLimit(args)).allowed).toBe(true);
    expect((await reserveRateLimit(args)).allowed).toBe(true);
    expect(await reserveRateLimit(args)).toMatchObject({ allowed: false, retryAfterMs: 60000 });
    expect((await getRateLimits()).usage[0].rpm).toBe(2);
    expect((await reserveRateLimit({ ...args, now: args.now + 60000 })).allowed).toBe(true);
  });
  it("enforces provider-wide caps across models and reconciles reserved tokens", async () => {
    const now = Date.now();
    const budgets = { p: { rpm: 2, tpm: 20 } };
    expect((await reserveRateLimit({ provider: "p", model: "a", budgets, promptTokens: 12, now })).allowed).toBe(true);
    await recordTokenUsage({ provider: "p", model: "a", tokens: -7, now });
    expect((await reserveRateLimit({ provider: "p", model: "b", budgets, promptTokens: 10, now })).allowed).toBe(true);
    expect((await reserveRateLimit({ provider: "p", model: "c", budgets, now })).allowed).toBe(false);
    expect((await getRateLimits()).usage.reduce((sum, row) => sum + row.tpm, 0)).toBe(15);
  });
  it("never exposes negative TPM after signed reconciliation", async () => {
    const now = Date.now();
    await reserveRateLimit({ provider: "p", model: "m", promptTokens: 5, now });
    await recordTokenUsage({ provider: "p", model: "m", tokens: -8, now });
    expect((await getRateLimits()).usage[0]).toMatchObject({ rpm: 1, rpd: 1, tpm: 0 });
    expect(await reserveRateLimit({ provider: "p", model: "m", budgets: { p: { tpm: 10 } }, promptTokens: 10, now })).toMatchObject({ allowed: true });
  });
  it("keeps the later cooldown, and clears only the targeted account", async () => {
    const now = Date.now();
    await setCooldown({ provider: "p", model: "m", connectionId: "a", expiresAtMs: now + 60000 });
    await setCooldown({ provider: "p", model: "m", connectionId: "a", expiresAtMs: now + 1000 });
    await setCooldown({ provider: "p", model: "m", connectionId: "b", expiresAtMs: now + 60000 });
    expect((await reserveRateLimit({ provider: "p", model: "m", connectionId: "a", now })).allowed).toBe(false);
    await clearCooldown({ provider: "p", model: "m", connectionId: "a" });
    expect((await reserveRateLimit({ provider: "p", model: "m", connectionId: "a", now })).allowed).toBe(true);
    expect((await getRateLimits()).cooldowns.map(row => row.connectionId)).toEqual(["b"]);
  });
  it("does not hide a model because just one of its active accounts is cooled down", async () => {
    const now = new Date().toISOString();
    for (const id of ["a", "b"]) state.db.run("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES(?, 'p', 'apikey', 1, '{}', ?, ?)", [id, now, now]);
    await setCooldown({ provider: "p", model: "m", connectionId: "a", expiresAtMs: Date.now() + 60000 });
    expect((await getModelAvailability({ provider: "p", model: "m" })).limited).toBe(false);
    await setCooldown({ provider: "p", model: "m", connectionId: "b", expiresAtMs: Date.now() + 60000 });
    expect((await getModelAvailability({ provider: "p", model: "m" })).limited).toBe(true);
  });
  it("honors noauth cooldowns without inventing an empty-account fallback", async () => {
    await setCooldown({ provider: "p", model: "m", connectionId: "noauth", expiresAtMs: Date.now() + 60000 });
    expect(await getModelAvailability({ provider: "p", model: "m" })).toMatchObject({ limited: true, headroom: null });
    await clearCooldown({ provider: "p", model: "m", connectionId: "noauth" });
    expect(await getModelAvailability({ provider: "p", model: "m" })).toEqual({ limited: false, retryAfterMs: 0, headroom: null });
  });
  it("reports quota headroom from the tightest configured provider or account budget", async () => {
    const budgets = { p: { rpm: 10, tpm: 100 }, "p/m": { rpd: 2 } };
    await reserveRateLimit({ provider: "p", model: "m", connectionId: "noauth", budgets, promptTokens: 20 });
    expect(await getModelAvailability({ provider: "p", model: "m", budgets })).toEqual({ limited: false, retryAfterMs: 0, headroom: 0.5 });
    await reserveRateLimit({ provider: "p", model: "m", connectionId: "noauth", budgets });
    expect(await getModelAvailability({ provider: "p", model: "m", budgets })).toMatchObject({ limited: true, headroom: 0 });
  });
  it("uses the best eligible account headroom and excludes cooled accounts", async () => {
    const now = new Date().toISOString();
    for (const id of ["a", "b"]) state.db.run("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES(?, 'p', 'apikey', 1, '{}', ?, ?)", [id, now, now]);
    const budgets = { "p/m": { rpm: 4 } };
    await reserveRateLimit({ provider: "p", model: "m", connectionId: "a", budgets });
    expect((await getModelAvailability({ provider: "p", model: "m", budgets })).headroom).toBe(1);
    await setCooldown({ provider: "p", model: "m", connectionId: "b", expiresAtMs: Date.now() + 60000 });
    expect((await getModelAvailability({ provider: "p", model: "m", budgets })).headroom).toBe(0.75);
  });
});
