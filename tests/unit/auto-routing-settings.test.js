import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  value: {},
  candidates: [{ id: "free/text", provider: "free", providerName: "Free provider", model: "text", name: "Text" }],
  update: vi.fn(async (updates) => ({ ...store.value, ...updates })),
  enumerate: vi.fn(async () => store.candidates),
  rank: vi.fn(async ({ models }) => ({
    order: models,
    details: models.map((id, index) => ({ id, rank: index + 1, score: 0.5, ttftMs: null, successRate: null, headroom: null, limited: false, retryAfterMs: 0 })),
  })),
}));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => store.value, updateSettings: store.update }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: vi.fn() }));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));
vi.mock("@/lib/services/autoRouting.js", () => ({
  listAutoRoutingCandidates: store.enumerate,
  filterApprovedAutoCandidates: (candidates, eligible) => candidates.filter(({ id }) => Object.prototype.hasOwnProperty.call(eligible, id)),
  resolveAutoRoutingOrder: store.rank,
}));

import { mergeWithDefaults } from "@/lib/db/repos/settingsRepo.js";
import { GET, PATCH } from "@/app/api/settings/route.js";
const patch = (value) => PATCH(new Request("http://localhost/api/settings", {
  method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
}));

beforeEach(() => {
  vi.clearAllMocks();
  store.value = mergeWithDefaults({ password: "secret-hash", oidcClientSecret: "secret-client" });
});

describe("auto-routing public settings contract", () => {
  it("defaults to explicit-request availability, balanced strategy, and no approved endpoints", () => {
    expect(mergeWithDefaults({})).toMatchObject({ autoRoutingEnabled: true, autoRoutingStrategy: "balanced", autoRoutingEligible: {} });
  });
  it.each(["balanced", "fastest", "reliable", "priority"])("persists strategy %s and explicit endpoint priorities", async (strategy) => {
    const updates = { autoRoutingEnabled: true, autoRoutingStrategy: strategy, autoRoutingEligible: { "free/vendor/model:free": 0, "other/text": 10 } };
    const response = await patch(updates);
    expect(response.status).toBe(200);
    expect(store.update).toHaveBeenCalledWith(updates);
    expect(await response.json()).toMatchObject(updates);
  });
  it("lets the admin disable routing or remove every approval", async () => {
    expect((await patch({ autoRoutingEnabled: false, autoRoutingEligible: {} })).status).toBe(200);
    expect(store.update).toHaveBeenCalledWith({ autoRoutingEnabled: false, autoRoutingEligible: {} });
  });
  it.each([
    null, [], { autoRoutingEnabled: "true" }, { autoRoutingEnabled: 1 },
    { autoRoutingStrategy: "auto:fast" }, { autoRoutingStrategy: "round-robin" }, { autoRoutingStrategy: null },
    { autoRoutingEligible: null }, { autoRoutingEligible: [] },
    { autoRoutingEligible: { "free/text": true } }, { autoRoutingEligible: { "free/text": "0" } },
    { autoRoutingEligible: { "free/text": -1 } }, { autoRoutingEligible: { "free/text": 0.5 } },
    { autoRoutingEligible: { "free/text": 10001 } },
    { autoRoutingEligible: { "free/text": 0, "other/text": 0 } },
    { autoRoutingEligible: { "no-provider": 0 } }, { autoRoutingEligible: { "free/": 0 } },
    { autoRoutingEligible: { "free//text": 0 } }, { autoRoutingEligible: { "free/t ext": 0 } },
    { autoRoutingEligible: { "constructor/text": 0 } },
    { autoRoutingEligible: Object.fromEntries(Array.from({ length: 1001 }, (_, index) => [`free/text-${index}`, index])) },
  ])("rejects malformed routing settings without any write: %j", async (value) => {
    const response = await patch(value);
    expect(response.status).toBe(400);
    expect(store.update).not.toHaveBeenCalled();
  });
  it("only enumerates available endpoints when the dashboard requests them and never exposes secrets", async () => {
    const normal = await GET(new Request("http://localhost/api/settings"));
    expect((await normal.json()).autoRoutingCandidates).toBeUndefined();
    expect(store.enumerate).not.toHaveBeenCalled();
    expect(store.rank).not.toHaveBeenCalled();
    const response = await GET(new Request("http://localhost/api/settings?autoRoutingCandidates=1"));
    const body = await response.json();
    expect(body.autoRoutingCandidates).toEqual(store.candidates);
    expect(store.enumerate).toHaveBeenCalledTimes(1);
    expect(body.autoRoutingRanking).toEqual({ order: [], details: [] });
    expect(Number.isFinite(Date.parse(body.autoRoutingRankedAt))).toBe(true);
    expect(store.rank).toHaveBeenCalledWith({ models: [], strategy: "balanced", budgets: {}, detailed: true });
    expect(body.password).toBeUndefined();
    expect(body.oidcClientSecret).toBeUndefined();
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("ranks only available approved endpoints using saved strategy, manual priority and budgets", async () => {
    store.value = { ...store.value, autoRoutingStrategy: "reliable", autoRoutingEligible: { "missing/text": 0, "free/text": 9, "other/text": 1 }, rateLimitBudgets: { free: { rpm: 10 } } };
    store.enumerate.mockResolvedValueOnce([...store.candidates,
      { id: "other/text", provider: "other", providerName: "Other", model: "text", name: "Text" },
      { id: "unapproved/text", provider: "unapproved", providerName: "Unapproved", model: "text", name: "Text" },
    ]);
    const response = await GET(new Request("http://localhost/api/settings?autoRoutingCandidates=1"));
    const body = await response.json();
    expect(store.rank).toHaveBeenCalledWith({ models: ["other/text", "free/text"], strategy: "reliable", budgets: { free: { rpm: 10 } }, detailed: true });
    expect(body.autoRoutingRanking.order).toEqual(["other/text", "free/text"]);
    expect(body.autoRoutingRanking.details).toEqual([
      { id: "other/text", rank: 1, score: 0.5, ttftMs: null, successRate: null, headroom: null, limited: false, retryAfterMs: 0 },
      { id: "free/text", rank: 2, score: 0.5, ttftMs: null, successRate: null, headroom: null, limited: false, retryAfterMs: 0 },
    ]);
  });
});
