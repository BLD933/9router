import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ update: vi.fn(async value => value) }));
vi.mock("@/lib/localDb", () => ({ getSettings: vi.fn(), updateSettings: store.update }));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));
import { PATCH } from "@/app/api/settings/route.js";

const patch = body => PATCH(new Request("http://localhost/api/settings", {
  method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}));
beforeEach(() => { store.update.mockClear(); });

describe("routing settings API", () => {
  it("persists opt-in cache settings and provider/model budgets including unlimited zeros", async () => {
    const settings = { responseCacheEnabled: true, responseCacheTtlSec: 45, healthProbeSkipPaid: true,
      rateLimitBudgets: { p: { rpm: 30 }, "p/m": { rpd: 200, tpm: 0 } } };
    const response = await patch(settings);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(settings);
    expect(store.update).toHaveBeenCalledWith(settings);
  });
  it.each([
    null, [], { responseCacheEnabled: "false" }, { healthProbeSkipPaid: 0 },
    { responseCacheTtlSec: 0 }, { responseCacheTtlSec: 0.5 }, { responseCacheTtlSec: 86401 },
    { rateLimitBudgets: null }, { rateLimitBudgets: [] },
    { rateLimitBudgets: { p: { rpm: -1 } } }, { rateLimitBudgets: { p: { rpm: 1.5 } } },
    { rateLimitBudgets: { p: { rpm: "10" } } }, { rateLimitBudgets: { p: { unknown: 1 } } },
    { rateLimitBudgets: { constructor: { rpm: 1 } } },
  ])("rejects malformed controls before persisting: %j", async body => {
    const response = await patch(body);
    expect(response.status).toBe(400);
    expect(store.update).not.toHaveBeenCalled();
  });
});
