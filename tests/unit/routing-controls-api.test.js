import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  analytics: vi.fn(), limits: vi.fn(), clear: vi.fn(), connections: vi.fn(), update: vi.fn(), probe: vi.fn(),
}));
vi.mock("@/lib/db/repos/analyticsRepo.js", () => ({ getAnalytics: state.analytics }));
vi.mock("@/lib/db/repos/rateLimitRepo.js", () => ({ getRateLimits: state.limits, clearCooldown: state.clear }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ getProviderConnections: state.connections, updateProviderConnection: state.update }));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ rateLimitBudgets: { p: { rpm: 5 } } }) }));
vi.mock("@/lib/services/probeService.js", () => ({ probeProviderModel: state.probe }));
import { GET as analytics } from "@/app/api/analytics/route.js";
import { GET as rateLimits, DELETE as reset } from "@/app/api/rate-limits/route.js";
import { POST as probe } from "@/app/api/providers/probe/route.js";

const request = (url, method = "GET", body) => new Request(`http://localhost${url}`, {
  method,
  ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
});
const future = () => new Date(Date.now() + 60000).toISOString();
beforeEach(() => {
  vi.resetAllMocks();
  state.analytics.mockResolvedValue({ summary: { totalRequests: 3 }, models: [], hourly: [], traces: [] });
  state.limits.mockResolvedValue({ usage: [], cooldowns: [] });
  state.connections.mockResolvedValue([]);
  state.probe.mockResolvedValue({ provider: "p", model: "m", status: 200 });
});

describe("analytics API", () => {
  it("forwards exact range/provider/model filters without caching dashboard data", async () => {
    const response = await analytics(request("/api/analytics?range=7d&provider=p&model=m"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json()).summary.totalRequests).toBe(3);
    expect(state.analytics).toHaveBeenCalledWith({ range: "7d", provider: "p", model: "m" });
  });
  it("rejects unsupported ranges without querying telemetry", async () => {
    expect((await analytics(request("/api/analytics?range=year"))).status).toBe(400);
    expect(state.analytics).not.toHaveBeenCalled();
  });
  it("forwards validated history filters, pagination and explicit missing-connection scope", async () => {
    const response = await analytics(request("/api/analytics?range=30d&connectionId=&q=OpenAI%20timeout&outcome=success&errorCategory=rate_limit&page=2&limit=25"));
    expect(response.status).toBe(200);
    expect(state.analytics).toHaveBeenCalledWith({ range: "30d", provider: undefined, model: undefined, connectionId: "", q: "OpenAI timeout", outcome: "success", errorCategory: "rate_limit", page: 2, limit: 25 });
  });
  it.each(["page=0", "page=-1", "page=1.5", "page=1001", "page=1e2", "limit=0", "limit=101", "limit=NaN", "limit=", "outcome=unknown", "errorCategory=unknown", "connectionId=" + "x".repeat(201), "q=" + "x".repeat(201), "q=a%00b"])("rejects invalid history query before telemetry access: %s", async query => {
    expect((await analytics(request(`/api/analytics?${query}`))).status).toBe(400);
    expect(state.analytics).not.toHaveBeenCalled();
  });
});

describe("rate-limit controls API", () => {
  it("preserves an explicit wildcard filter separately from omitted filters", async () => {
    expect((await rateLimits(request("/api/rate-limits?provider=p&model=&connectionId="))).status).toBe(200);
    expect(state.limits).toHaveBeenCalledWith({ provider: "p", model: "", connectionId: "", budgets: { p: { rpm: 5 } } });
  });
  it("clears only the selected model/account and keeps unrelated active locks and health state", async () => {
    state.connections.mockResolvedValue([
      { id: "a", modelLock_m: future(), modelLock_other: future(), modelLock___all: future(), rateLimitedUntil: future() },
      { id: "b", modelLock_m: future() },
    ]);
    const response = await reset(request("/api/rate-limits", "DELETE", { provider: "p", model: "m", connectionId: "a" }));
    expect(response.status).toBe(200);
    expect(state.clear).toHaveBeenCalledWith({ provider: "p", model: "m", connectionId: "a" });
    expect(state.connections).toHaveBeenCalledWith({ provider: "p" });
    expect(state.update).toHaveBeenCalledExactlyOnceWith("a", { modelLock_m: null });
  });
  it("clears the account-wide lock without erasing a separate model lock", async () => {
    state.connections.mockResolvedValue([{ id: "a", modelLock___all: future(), modelLock_m: future(), rateLimitedUntil: future() }]);
    await reset(request("/api/rate-limits", "DELETE", { provider: "p", model: "", connectionId: "a" }));
    expect(state.update).toHaveBeenCalledExactlyOnceWith("a", { rateLimitedUntil: null, modelLock___all: null });
  });
  it("clears all locks in an explicitly selected account and reactivates it", async () => {
    state.connections.mockResolvedValue([{ id: "a", modelLock___all: future(), modelLock_m: future(), rateLimitedUntil: future() }]);
    await reset(request("/api/rate-limits?provider=p&connectionId=a", "DELETE"));
    expect(state.update).toHaveBeenCalledExactlyOnceWith("a", {
      rateLimitedUntil: null, modelLock___all: null, modelLock_m: null,
      testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0,
    });
  });
  it.each([null, [], { provider: null }, { model: null }, { connectionId: null }, { model: 5 }])("rejects malformed reset scopes before any destructive call: %j", async body => {
    expect((await reset(request("/api/rate-limits", "DELETE", body))).status).toBe(400);
    expect(state.clear).not.toHaveBeenCalled();
    expect(state.update).not.toHaveBeenCalled();
  });
  it("does not report success when legacy lock persistence fails", async () => {
    state.connections.mockResolvedValue([{ id: "a", modelLock_m: future() }]);
    state.update.mockRejectedValue(new Error("database unavailable"));
    const response = await reset(request("/api/rate-limits", "DELETE", { provider: "p", model: "m", connectionId: "a" }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "database unavailable" });
  });
});

describe("manual probe API", () => {
  it("uses the authenticated probe service with trimmed IDs and explicit force", async () => {
    const response = await probe(request("/api/providers/probe", "POST", { provider: " p ", model: " m ", connectionId: "a", force: true }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(state.probe).toHaveBeenCalledExactlyOnceWith({ provider: "p", model: "m", connectionId: "a", force: true });
    expect(await response.json()).toEqual({ provider: "p", model: "m", status: 200 });
  });
  it.each([null, [], {}, { provider: "p", model: "" }, { provider: "p", model: "m", force: "true" }, { provider: "p", model: "m", connectionId: 1 }])("rejects invalid probes without making a provider request: %j", async body => {
    expect((await probe(request("/api/providers/probe", "POST", body))).status).toBe(400);
    expect(state.probe).not.toHaveBeenCalled();
  });
});
