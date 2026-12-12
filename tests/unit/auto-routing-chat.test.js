import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ settings: {}, keys: {}, metrics: [], candidates: [], failFirst: true }));
const mocks = vi.hoisted(() => ({ credentials: vi.fn(), core: vi.fn(), enumerate: vi.fn(), order: vi.fn(), cache: vi.fn() }));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => state.settings,
  getProviderNodeById: async () => null,
  getModelAliases: async () => ({}),
  getProviderNodes: async () => [],
  getComboByName: async (name) => name === "NamedCombo" ? { name, models: ["opencode/first", "opencode/second"] } : null,
  getCombos: async () => [{ name: "NamedCombo", models: ["opencode/first", "opencode/second"] }],
  getProviderConnections: async () => [],
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [{ name: "NamedCombo", models: ["opencode/first", "opencode/second"] }] }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async (key) => state.keys[key] || null }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ getProviderConnections: async () => [] }));
vi.mock("@/lib/db/repos/analyticsRepo.js", () => ({ getRoutingMetrics: async () => state.metrics }));
vi.mock("@/lib/db/repos/rateLimitRepo.js", () => ({ getModelAvailability: async () => ({ limited: false, retryAfterMs: 0 }) }));
vi.mock("@/lib/services/autoRouting.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, listAutoRoutingCandidates: mocks.enumerate, resolveAutoRoutingOrder: mocks.order };
});
vi.mock("@/lib/services/routingTelemetry.js", () => ({ createRequestTelemetry: () => ({ attempts: [], record: vi.fn() }), createAttemptObserver: () => vi.fn() }));
vi.mock("@/lib/services/responseCache.js", () => ({
  lookupResponseCache: mocks.cache,
  setResponseCacheHeader: (response) => response,
  storeResponseCache: vi.fn(),
  createCachedResponse: vi.fn(),
}));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.credentials,
  markAccountUnavailable: async () => ({ shouldFallback: false }),
  clearAccountError: vi.fn(),
  extractApiKey: (request) => request.headers.get("authorization")?.replace(/^Bearer /, "") || null,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_provider, credentials) => credentials, updateProviderCredentials: vi.fn() }));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.core }));

import { handleChat } from "@/sse/handlers/chat.js";
const { resolveAutoRoutingOrder } = await vi.importActual("@/lib/services/autoRouting.js");
const enc = new TextEncoder();
const frame = (text) => `data: ${JSON.stringify({ id: "test", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`;
const stream = (text) => new Response(new ReadableStream({ start(controller) {
  controller.enqueue(enc.encode(frame(text)));
  controller.enqueue(enc.encode("data: [DONE]\n\n"));
  controller.close();
} }), { headers: { "Content-Type": "text/event-stream" } });
const chat = (model = "auto", key = "open", extra = {}, headers = {}) => handleChat(new Request("http://localhost/v1/chat/completions", {
  method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...headers },
  body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "Hello" }], ...extra }),
}));
const triedModels = () => mocks.core.mock.calls.map(([options]) => `${options.modelInfo.provider}/${options.modelInfo.model}`);

beforeEach(() => {
  vi.clearAllMocks();
  state.settings = { requireApiKey: true, autoRoutingEnabled: true, autoRoutingStrategy: "priority", autoRoutingEligible: { "opencode/first": 0, "opencode/second": 1 }, comboStrategy: "fallback" };
  state.keys = {
    open: { id: "open", access: { restricted: false, allow: [] } },
    second: { id: "second", access: { restricted: true, allow: ["opencode/second"] } },
    autoOnly: { id: "autoOnly", access: { restricted: true, allow: ["auto"] } },
    comboOnly: { id: "comboOnly", access: { restricted: true, allow: ["NamedCombo"] } },
    none: { id: "none", access: { restricted: true, allow: [] } },
  };
  state.candidates = [
    { id: "opencode/first", provider: "opencode", model: "first", providerName: "OpenCode Free", name: "First" },
    { id: "opencode/second", provider: "opencode", model: "second", providerName: "OpenCode Free", name: "Second" },
  ];
  state.metrics = [];
  state.failFirst = true;
  mocks.enumerate.mockImplementation(async () => state.candidates);
  mocks.order.mockImplementation(resolveAutoRoutingOrder);
  mocks.cache.mockResolvedValue({ status: "bypass" });
  mocks.credentials.mockResolvedValue({ connectionId: "existing-account", connectionName: "Existing account" });
  mocks.core.mockImplementation(async ({ modelInfo }) => {
    if (state.failFirst && modelInfo.model === "first") return {
      success: false, status: 400, error: "Unsupported parameter for this model",
      response: Response.json({ error: { message: "Unsupported parameter for this model" } }, { status: 400 }),
    };
    return { success: true, response: stream(`from-${modelInfo.model}`) };
  });
});

describe("explicit auto chat routing", () => {
  it("returns request validation failures without trying another model", async () => {
    const response = await chat();
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Unsupported parameter");
    expect(triedModels()).toEqual(["opencode/first"]);
    expect(mocks.credentials).toHaveBeenCalledTimes(1);
  });
  it.each([[429, true], [408, true], [503, true], [400, false], [401, false]])("retries next model for status %s only before response commit", async (status, retry) => {
    state.failFirst = false;
    mocks.core.mockImplementation(async ({ modelInfo }) => modelInfo.model === "first" ? {
      success: false, status, error: "synthetic failure", response: Response.json({ error: { message: "synthetic failure" } }, { status }),
    } : { success: true, response: stream("from-second") });
    const response = await chat();
    expect(response.status).toBe(retry ? 200 : status);
    expect(triedModels()).toEqual(retry ? ["opencode/first", "opencode/second"] : ["opencode/first"]);
  });
  it.each([["auto", "reliable"], ["auto:fast", "fastest"], ["auto:reliable", "reliable"]])("resolves %s with strategy %s", async (model, strategy) => {
    state.settings.autoRoutingStrategy = "reliable";
    state.failFirst = false;
    const response = await chat(model);
    await response.text();
    expect(mocks.order).toHaveBeenCalledWith(expect.objectContaining({ strategy }));
  });
  it("lets the fastest strategy override the global setting using recent telemetry", async () => {
    state.failFirst = false;
    state.metrics = [
      { provider: "opencode", model: "first", avgTtftMs: 1000, successRate: 1 },
      { provider: "opencode", model: "second", avgTtftMs: 100, successRate: 0.8 },
    ];
    const response = await chat("auto:fast");
    expect(await response.text()).toContain("from-second");
    expect(triedModels()).toEqual(["opencode/second"]);
  });
  it("does not retry another model after a stream with real content has committed", async () => {
    state.failFirst = false;
    const response = await chat();
    expect(await response.text()).toContain("from-first");
    expect(triedModels()).toEqual(["opencode/first"]);
  });
  it("bypasses caches even when the caller explicitly enables them", async () => {
    const response = await chat("auto", "open", {}, { "x-9r-cache": "true" });
    await response.text();
    expect(mocks.cache).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, header: "false" }));
  });
  it("returns a clear no-candidate error without a provider call for empty or stale approvals", async () => {
    state.settings.autoRoutingEligible = { "paid/unknown": 0 };
    const response = await chat();
    expect(response.status).toBe(503);
    expect(await response.text()).toMatch(/No eligible free auto-routing endpoints/);
    expect(mocks.credentials).not.toHaveBeenCalled();
  });
  it.each([
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/a.png" } }] }] },
    { tools: [{ type: "function", function: { name: "search" } }] },
    { audio: { voice: "alloy" } },
  ])("rejects non-text auto requests before selecting any provider: %j", async (extra) => {
    expect((await chat("auto", "open", extra)).status).toBe(400);
    expect(mocks.enumerate).not.toHaveBeenCalled();
    expect(mocks.credentials).not.toHaveBeenCalled();
  });
  it("can disable explicit auto routing without changing named model behavior", async () => {
    state.settings.autoRoutingEnabled = false;
    expect((await chat()).status).toBe(400);
    const named = await chat("opencode/second");
    expect(named.status).toBe(200);
    expect(await named.text()).toContain("from-second");
    expect(mocks.enumerate).not.toHaveBeenCalled();
  });
  it("leaves existing named combo routing and key permissions unchanged", async () => {
    const response = await chat("NamedCombo", "comboOnly");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("from-second");
    expect(triedModels()).toEqual(["opencode/first", "opencode/second"]);
    expect(mocks.enumerate).not.toHaveBeenCalled();
  });
});

describe("restricted API keys cannot escape model access using auto", () => {
  it("filters every candidate to models independently permitted by the caller's key", async () => {
    const response = await chat("auto", "second");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("from-second");
    expect(triedModels()).toEqual(["opencode/second"]);
    expect(mocks.order).toHaveBeenCalledWith(expect.objectContaining({ models: ["opencode/second"] }));
  });
  it.each(["none", "autoOnly", "comboOnly"])("never authorizes endpoint substitution from the %s key's allow-list", async (key) => {
    expect((await chat("auto", key)).status).toBe(503);
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.core).not.toHaveBeenCalled();
  });
});
