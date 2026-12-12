import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ connections: [], metrics: [], limited: {}, disabled: {} }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ getProviderConnections: vi.fn(async () => state.connections) }));
vi.mock("@/lib/db/repos/disabledModelsRepo.js", () => ({ getDisabledModels: vi.fn(async () => state.disabled) }));
vi.mock("@/lib/db/repos/analyticsRepo.js", () => ({ getRoutingMetrics: vi.fn(async () => state.metrics) }));
vi.mock("@/lib/db/repos/rateLimitRepo.js", () => ({
  getModelAvailability: vi.fn(async ({ provider, model }) => state.limited[`${provider}/${model}`] || { limited: false, retryAfterMs: 0 }),
}));
vi.mock("@/sse/services/model.js", () => ({ getModelInfo: async (id) => {
  const slash = id.indexOf("/");
  return { provider: id.slice(0, slash), model: id.slice(slash + 1) };
} }));
vi.mock("open-sse/services/combo.js", () => ({ detectRequiredCapabilities: () => new Set() }));
vi.mock("@/shared/constants/providers.js", () => ({
  AI_PROVIDERS: { free: { name: "Free provider" }, public: { name: "Public free" }, paid: { name: "Paid provider" } },
  FREE_PROVIDERS: { free: { name: "Free provider" }, public: { name: "Public free", noAuth: true }, hidden: { noAuth: true, hidden: true }, disconnected: {} },
}));
vi.mock("@/shared/constants/models.js", () => ({
  PROVIDER_ID_TO_ALIAS: { free: "fr", public: "pb", hidden: "hd", disconnected: "dc" },
  PROVIDER_MODELS: {
    fr: [{ id: "text", name: "Text" }, { id: "vendor/nested", name: "Nested ID" }, { id: "premium", premier: true }, { id: "billed", theosPerRequest: 1 }, { id: "not-free", isFree: false }, { id: "image", kind: "image" }],
    pb: [{ id: "public-text", name: "Public text" }], hd: [{ id: "retired" }], dc: [{ id: "offline" }], paid: [{ id: "text" }],
  },
  getModelKind: (model) => model.kind,
}));

import { filterApprovedAutoCandidates, isTextOnlyAutoRequest, listAutoRoutingCandidates, resolveAutoRoutingOrder } from "@/lib/services/autoRouting.js";
import { getModelAvailability } from "@/lib/db/repos/rateLimitRepo.js";

beforeEach(() => {
  vi.clearAllMocks();
  state.connections = [{ id: "one", provider: "free", providerSpecificData: { enabledModels: ["unknown"] } }, { id: "two", provider: "free" }, { id: "paid", provider: "paid" }];
  state.metrics = [];
  state.limited = {};
  state.disabled = {};
});

describe("explicit free auto-routing endpoint resolution", () => {
  it("enumerates supported free chat lanes once, with human-readable provider names and exact endpoint IDs", async () => {
    const candidates = await listAutoRoutingCandidates();
    expect(candidates.map((candidate) => candidate.id).sort()).toEqual(["free/text", "free/vendor/nested", "public/public-text"]);
    expect(candidates.find((candidate) => candidate.id === "free/text")).toMatchObject({ provider: "free", providerName: "Free provider", model: "text", name: "Text" });
  });
  it("does not enable any endpoint by default or admit paid/unknown/stale approvals", async () => {
    const candidates = await listAutoRoutingCandidates();
    expect(filterApprovedAutoCandidates(candidates, {})).toEqual([]);
    expect(filterApprovedAutoCandidates(candidates, { "paid/text": 0, "free/unknown": 1, "hidden/retired": 2, "disconnected/offline": 3 })).toEqual([]);
    expect(filterApprovedAutoCandidates(candidates, { "free/text": 0 }).map((candidate) => candidate.id)).toEqual(["free/text"]);
    expect(filterApprovedAutoCandidates(candidates, { "free/text": false })).toEqual([]);
  });
  it("removes account-backed endpoints when their provider has no active connection", async () => {
    state.connections = [];
    expect((await listAutoRoutingCandidates()).map((candidate) => candidate.id)).toEqual(["public/public-text"]);
  });
  it("never selects endpoints disabled under the canonical provider ID or catalog alias", async () => {
    state.disabled = { free: ["text"], fr: ["vendor/nested"] };
    expect((await listAutoRoutingCandidates()).map((candidate) => candidate.id)).toEqual(["public/public-text"]);
  });
});

describe("auto-routing text-only contract", () => {
  it.each([
    { messages: [{ role: "user", content: "Hello" }], stream: true },
    { messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] },
    { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] }] },
    { contents: [{ role: "user", parts: [{ text: "Hello" }] }], modalities: ["text"] },
  ])("accepts ordinary text requests: %j", (body) => expect(isTextOnlyAutoRequest(body)).toBe(true));
  it.each([
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/image.png" } }] }] },
    { messages: [{ role: "assistant", content: [{ type: "tool_use", name: "search" }] }] },
    { messages: [{ role: "tool", content: "result" }] },
    { contents: [{ parts: [{ inlineData: { mimeType: "image/png", data: "aGVsbG8=" } }] }] },
    { contents: [{ parts: [{ fileData: { fileUri: "gs://bucket/doc" } }] }] },
    { messages: [{ role: "user", content: "data:audio/wav;base64,AA==" }] },
    { tools: [{ type: "function", function: { name: "run" } }] },
    { functions: [{ name: "run" }] }, { tool_choice: "auto" },
    { modalities: ["text", "audio"] }, { audio: { voice: "alloy" } },
    { generationConfig: { responseModalities: ["AUDIO"] } },
    { generation_config: { response_mime_type: "application/json" } },
    { response_format: { type: "json_schema", json_schema: {} } },
    { input: [{ type: "input_file", file_id: "file-x" }] },
  ])("rejects capability payloads anywhere in the input/history: %j", (body) => expect(isTextOnlyAutoRequest(body)).toBe(false));
});

describe("deterministic auto-routing order", () => {
  const models = ["free/slow", "free/fast", "free/middle"];
  beforeEach(() => {
    state.metrics = [
      { provider: "free", model: "slow", avgTtftMs: 900, successRate: 1 },
      { provider: "free", model: "fast", avgTtftMs: 100, successRate: 0.4 },
      { provider: "free", model: "middle", avgTtftMs: 300, successRate: 0.95 },
    ];
  });
  it.each([
    ["fastest", ["free/fast", "free/middle", "free/slow"]],
    ["reliable", ["free/slow", "free/middle", "free/fast"]],
    ["priority", models], ["balanced", models],
  ])("uses %s scoring and the manual order for ties", async (strategy, expected) => {
    const resolve = () => resolveAutoRoutingOrder({ models, strategy });
    expect(await resolve()).toEqual(expected);
    expect(await resolve()).toEqual(expected);
  });
  it("always prefers quota-available models and passes configured budgets into existing availability checks", async () => {
    state.limited["free/fast"] = { limited: true, retryAfterMs: 5000 };
    const budgets = { free: { rpm: 10 } };
    expect(await resolveAutoRoutingOrder({ models, strategy: "fastest", budgets })).toEqual(["free/middle", "free/slow"]);
    expect(getModelAvailability).toHaveBeenCalledWith({ provider: "free", model: "fast", budgets });
  });
  it("never dispatches when every model is quota-limited, but reports retry details", async () => {
    for (const [index, model] of models.entries()) state.limited[model] = { limited: true, retryAfterMs: (3 - index) * 1000 };
    expect(await resolveAutoRoutingOrder({ models, strategy: "priority" })).toEqual([]);
    const result = await resolveAutoRoutingOrder({ models, strategy: "priority", detailed: true });
    expect(result.order).toEqual([]);
    expect(result.details.map((row) => row.id)).toEqual([...models].reverse());
    expect(result.details.every((row) => row.limited && row.rank === null)).toBe(true);
    expect(result.details[0].retryAfterMs).toBe(1000);
  });
  it("uses neutral scores for missing metrics and preserves manual order for equal observations", async () => {
    state.metrics = [{ provider: "free", model: "fast", avgTtftMs: 100, successRate: 1 }, { provider: "free", model: "slow", avgTtftMs: 100, successRate: 1 }];
    expect(await resolveAutoRoutingOrder({ models, strategy: "balanced" })).toEqual(models);
    state.metrics = [];
    expect(await resolveAutoRoutingOrder({ models, strategy: "fastest" })).toEqual(models);
  });
  it("balances measured quota headroom with reliability and TTFT, exposing dispatch ranks", async () => {
    for (const model of models) state.limited[model] = { limited: false, retryAfterMs: 0, headroom: model === "free/middle" ? 0.9 : 0.1 };
    const result = await resolveAutoRoutingOrder({ models, detailed: true });
    expect(result.order).toEqual(["free/middle", "free/slow", "free/fast"]);
    expect(result.details).toEqual([
      { id: "free/middle", rank: 1, score: 1, ttftMs: 300, successRate: 0.95, headroom: 0.9, limited: false, retryAfterMs: 0 },
      { id: "free/slow", rank: 2, score: 2, ttftMs: 900, successRate: 1, headroom: 0.1, limited: false, retryAfterMs: 0 },
      { id: "free/fast", rank: 3, score: 2, ttftMs: 100, successRate: 0.4, headroom: 0.1, limited: false, retryAfterMs: 0 },
    ]);
    expect(await resolveAutoRoutingOrder({ models })).toEqual(result.order);
  });
  it("reports unknown measurements as null and keeps manual cold-start order", async () => {
    state.metrics = [];
    const result = await resolveAutoRoutingOrder({ models, detailed: true });
    expect(result.order).toEqual(models);
    expect(result.details[0]).toEqual({ id: models[0], rank: 1, score: 1.5, ttftMs: null, successRate: null, headroom: null, limited: false, retryAfterMs: 0 });
    expect(await resolveAutoRoutingOrder({ models: [], detailed: true })).toEqual({ order: [], details: [] });
  });
  it("includes observed metrics in priority details without changing manual dispatch order", async () => {
    const result = await resolveAutoRoutingOrder({ models, strategy: "priority", detailed: true });
    expect(result.order).toEqual(models);
    expect(result.details[0]).toMatchObject({ id: "free/slow", rank: 1, score: 0, ttftMs: 900, successRate: 1 });
  });
});
