import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ settings: {}, combos: [] }));
const mocks = vi.hoisted(() => ({
  core: vi.fn(), credentials: vi.fn(), unavailable: vi.fn(), cache: vi.fn(), store: vi.fn(),
  execute: vi.fn(), detail: vi.fn(), usage: vi.fn(), record: vi.fn(), reserve: vi.fn(), tokens: vi.fn(), cooldown: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => state.settings,
  getProviderNodeById: async () => null,
  getModelAliases: async () => ({}),
  getProviderNodes: async () => [],
  getProviderConnections: async () => [],
  getComboByName: async (name) => state.combos.find((combo) => combo.name === name) || null,
  getCombos: async () => state.combos,
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => state.combos }));
vi.mock("@/lib/db/repos/analyticsRepo.js", () => ({ recordAttempt: mocks.record, getRoutingMetrics: async () => [] }));
vi.mock("@/lib/db/repos/rateLimitRepo.js", () => ({
  reserveRateLimit: mocks.reserve, recordTokenUsage: mocks.tokens, setCooldown: mocks.cooldown,
  getModelAvailability: async () => ({ limited: false, retryAfterMs: 0 }),
}));
vi.mock("@/lib/services/responseCache.js", () => ({
  lookupResponseCache: mocks.cache, storeResponseCache: mocks.store,
  setResponseCacheHeader: (response) => response, createCachedResponse: vi.fn(),
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.credentials, markAccountUnavailable: mocks.unavailable,
  clearAccountError: vi.fn(), isValidApiKey: async (key) => key === "ordinary-key",
  extractApiKey: (request) => request.headers.get("authorization")?.replace(/^Bearer /, "") || null,
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => ({ restricted: false }), enforceKeyAccess: async () => null,
  enforceKeyAccessResolved: async () => null, filterAdapterModels: async (_access, models) => models,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials, updateProviderCredentials: vi.fn(),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: mocks.detail, saveRequestUsage: mocks.usage,
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.core }));
vi.mock("open-sse/executors/index.js", () => ({ getExecutor: () => ({ noAuth: true, execute: mocks.execute }) }));

import { handleChat, handleInspectorReplay } from "@/sse/handlers/chat.js";
import { isInspectorReplay, withInspectorReplay } from "@/lib/services/inspectorReplayContext.js";
import { createAttemptObserver, createRequestTelemetry } from "@/lib/services/routingTelemetry.js";
import { createRequestLogger, logError } from "open-sse/utils/requestLogger.js";
import { applyKiroSessionReplay, clearKiroSessionReplayStore } from "open-sse/utils/kiroSessionReplay.js";
import * as logger from "@/sse/utils/logger.js";
const { handleChatCore: realCore } = await vi.importActual("open-sse/handlers/chatCore.js");

const secret = "private-inspector-prompt-and-provider-secret";
const completion = () => Response.json({
  id: "inspector-test", object: "chat.completion", model: "gpt-4o",
  choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
});
const request = (body = {}, headers = {}) => new Request("http://localhost/v1/chat/completions", {
  method: "POST", headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify({ model: "openai/gpt-4o", messages: [{ role: "user", content: secret }], ...body }),
});

beforeEach(() => {
  vi.clearAllMocks();
  clearKiroSessionReplayStore();
  state.settings = { requireApiKey: true, responseCacheEnabled: true, comboStrategy: "fallback" };
  state.combos = [];
  mocks.cache.mockResolvedValue({ status: "bypass" });
  mocks.credentials.mockImplementation(async (_provider, excluded) => excluded?.size ? null : { connectionId: "account", apiKey: "provider-secret", providerSpecificData: {} });
  mocks.unavailable.mockResolvedValue({ shouldFallback: false });
  mocks.core.mockImplementation(async () => ({ success: true, response: completion() }));
  mocks.reserve.mockResolvedValue({ allowed: true });
  mocks.tokens.mockResolvedValue(undefined);
  mocks.cooldown.mockResolvedValue(undefined);
  mocks.record.mockResolvedValue(undefined);
  mocks.detail.mockResolvedValue(undefined);
  mocks.usage.mockResolvedValue(undefined);
  mocks.execute.mockImplementation(async () => ({ response: completion(), url: "https://upstream.test/chat", headers: {}, transformedBody: null }));
});
afterEach(() => vi.restoreAllMocks());

describe("trusted inspector routing", () => {
  it("cannot be enabled on a public request using headers or body flags", async () => {
    const response = await handleChat(request({ inspectorReplay: true, internal: true }, { "x-9r-inspector-replay": "true" }));
    expect(response.status).toBe(401);
    expect(mocks.core).not.toHaveBeenCalled();
    expect(isInspectorReplay()).toBe(false);
  });

  it("bypasses key enforcement and both cache directions only inside the wrapper while retaining function tools", async () => {
    mocks.cache.mockResolvedValue({ status: "miss", key: "must-not-store" });
    const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }];
    const messages = [{ role: "user", content: secret }, { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } }] }, { role: "tool", tool_call_id: "call-1", content: "earlier-result" }];
    const response = await handleInspectorReplay(request({ stream: true, tools, tool_choice: "auto", parallel_tool_calls: false, messages }, { Authorization: "Bearer captured-secret", "x-9r-cache": "true" }));
    expect(response.status).toBe(200);
    expect((await response.json()).choices[0].message.content).toBe("done");
    expect(mocks.core).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({ stream: false, tools, tool_choice: "auto", parallel_tool_calls: false, messages }), apiKey: null }));
    expect(mocks.cache).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, header: "false", apiKey: null, authorization: null }));
    expect(mocks.store).not.toHaveBeenCalled();
    const { clientRawRequest } = mocks.core.mock.calls[0][0];
    expect(clientRawRequest.headers).not.toHaveProperty("authorization");
    expect(clientRawRequest.headers.accept).toBe("application/json");
    expect(isInspectorReplay()).toBe(false);
  });

  it("keeps concurrent ordinary requests outside the replay privacy scope", async () => {
    let release;
    let entered;
    const ready = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const scopes = [];
    mocks.core.mockImplementation(async ({ apiKey }) => {
      scopes.push([apiKey, isInspectorReplay()]);
      if (!apiKey) { entered(); await gate; scopes.push(["after-await", isInspectorReplay()]); }
      return { success: true, response: completion() };
    });
    const replay = handleInspectorReplay(request());
    await ready;
    try {
      const ordinary = await handleChat(request({}, { Authorization: "Bearer ordinary-key" }));
      expect(ordinary.status).toBe(200);
      expect(isInspectorReplay()).toBe(false);
    } finally { release(); }
    expect((await replay).status).toBe(200);
    expect(scopes).toEqual([[null, true], ["ordinary-key", false], ["after-await", true]]);
  });

  it("preserves private scope through nested combo fallback", async () => {
    state.combos = [{ name: "Outer", models: ["Inner"] }, { name: "Inner", models: ["openai/gpt-4o", "openai/gpt-4o-mini"] }];
    mocks.core.mockImplementation(async ({ modelInfo }) => {
      expect(isInspectorReplay()).toBe(true);
      if (modelInfo.model === "gpt-4o") return { success: false, status: 503, error: secret, response: Response.json({ error: secret }, { status: 503 }) };
      return { success: true, response: completion() };
    });
    mocks.unavailable.mockResolvedValue({ shouldFallback: true });
    const response = await handleInspectorReplay(request({ model: "Outer" }));
    expect(response.status).toBe(200);
    expect(mocks.core.mock.calls.map(([options]) => options.modelInfo.model)).toEqual(["gpt-4o", "gpt-4o-mini"]);
    expect(isInspectorReplay()).toBe(false);
  });

  it.each(["devin-cli/test", "cursor/test"])("blocks unsafe resolved agent executor %s", async (model) => {
    const response = await handleInspectorReplay(request({ model }));
    expect(response.status).toBe(400);
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.core).not.toHaveBeenCalled();
  });

  it.each([401, 429, 503])("returns only status/category metadata for upstream HTTP %s errors", async (status) => {
    mocks.core.mockResolvedValue({ success: false, status, error: secret, response: new Response(secret, { status, headers: { "x-provider-secret": secret } }) });
    const response = await handleInspectorReplay(request());
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain(secret);
    expect(response.headers.get("x-provider-secret")).toBeNull();
    expect(mocks.core).toHaveBeenCalledTimes(1);
  });

  it("does not retry thrown transport failures or expose their messages", async () => {
    mocks.core.mockRejectedValue(new Error(secret));
    const response = await handleInspectorReplay(request());
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(secret);
    expect(mocks.core).toHaveBeenCalledTimes(1);
    expect(isInspectorReplay()).toBe(false);
  });
});

describe("replay payload sinks and retained metadata", () => {
  it("uses no-op request/file loggers and suppresses console payload errors", async () => {
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const replayLogger = await withInspectorReplay(async () => {
      const log = await createRequestLogger("openai", "openai", "model");
      log.logClientRawRequest("/v1/chat/completions", { secret }, { Authorization: secret });
      log.logError(new Error(secret), { secret });
      log.appendProviderChunk(secret);
      logError("openai", { error: new Error(secret), requestBody: { secret } });
      logger.error("CHAT", secret, { secret });
      logger.errorLine("CHAT", "", secret);
      return log;
    });
    expect(replayLogger.sessionPath).toBeNull();
    expect(consoleLog).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each(["openai-compatible-inspector", "openai"])("suppresses %s request details while keeping token usage", async (provider) => {
    if (provider === "openai") mocks.execute.mockImplementation(async () => ({
      response: new Response(`data: ${JSON.stringify({ id: "inspector-test", model: "gpt-4o", choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } }),
      url: "https://upstream.test/chat", headers: {}, transformedBody: null,
    }));
    const result = await withInspectorReplay(() => realCore({
      body: { model: "gpt-4o", stream: false, messages: [{ role: "user", content: secret }] },
      modelInfo: { provider, model: "gpt-4o" }, credentials: { apiKey: "provider-secret", providerSpecificData: {} },
      connectionId: "account", log: logger,
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: { accept: "application/json" }, body: { secret } },
      rtkEnabled: false, headroomEnabled: false, cavemanEnabled: false, ponytailEnabled: false,
    }));
    expect(result.success).toBe(true);
    expect((await result.response.json()).choices[0].message.content).toBe("done");
    expect(mocks.detail).not.toHaveBeenCalled();
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({ provider, model: "gpt-4o", tokens: expect.objectContaining({ prompt_tokens: 11, completion_tokens: 7 }) }));
  });

  it("retains rate-limit accounting and sanitized analytics even when completion happens after the scope exits", async () => {
    const telemetry = withInspectorReplay(() => createRequestTelemetry({ requestId: "private-request" }));
    const observer = await withInspectorReplay(() => createAttemptObserver({ telemetry, provider: "openai", model: "gpt-4o", connectionId: "account", body: { messages: [{ role: "user", content: secret }] } })());
    await observer.headers(new Response(null, { status: 429, headers: { "retry-after": "2" } }));
    observer.usage({ input_tokens: 11, output_tokens: 7 }, true);
    const event = observer.finish({ outcome: "error", status: 429, errorSummary: secret });
    await Promise.resolve();
    expect(event).toMatchObject({ provider: "openai", model: "gpt-4o", connectionId: "account", status: 429, promptTokens: 11, completionTokens: 7, errorSummary: "HTTP 429" });
    expect(mocks.reserve).toHaveBeenCalledTimes(1);
    expect(mocks.tokens).toHaveBeenCalledTimes(1);
    expect(mocks.cooldown).toHaveBeenCalledWith(expect.objectContaining({ source: "retry-after" }));
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ errorSummary: "HTTP 429" }));
    expect(JSON.stringify(mocks.record.mock.calls)).not.toContain(secret);
  });

  it("neither reads nor overwrites Kiro session prompt history during replay", () => {
    const options = { conversationId: "conversation", connectionId: "account", modelId: "model", systemPrompt: "system" };
    applyKiroSessionReplay({ ...options, currentMessage: { userInputMessage: { content: "ordinary-first" } } });
    const replay = withInspectorReplay(() => applyKiroSessionReplay({ ...options, currentMessage: { userInputMessage: { content: secret } } }));
    expect(replay.replayed).toBe(false);
    expect(JSON.stringify(replay)).not.toContain("ordinary-first");
    const ordinary = applyKiroSessionReplay({ ...options, currentMessage: { userInputMessage: { content: "ordinary-next" } } });
    expect(ordinary.replayed).toBe(true);
    expect(JSON.stringify(ordinary)).toContain("ordinary-first");
    expect(JSON.stringify(ordinary)).not.toContain(secret);
  });
});
