import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ kv: new Map(), details: {}, settings: {}, connections: [], disabled: {}, dispatch: vi.fn(), session: vi.fn() }));
vi.mock("@/lib/auth/dashboardSession.js", () => ({ getDashboardAuthSession: (...args) => state.session(...args) }));
vi.mock("@/lib/localDb.js", () => ({
  getSettings: async () => state.settings,
  getProviderConnections: async () => state.connections,
  getProviderNodes: async () => [], getCustomModels: async () => [], getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb.js", () => ({ getDisabledModels: async () => state.disabled }));
vi.mock("@/lib/db/repos/requestDetailsRepo.js", () => ({ getRequestDetailById: async (id) => state.details[id] || null }));
vi.mock("@/shared/constants/providers.js", () => ({
  AI_PROVIDERS: { openai: { name: "OpenAI" }, free: { name: "Free", noAuth: true }, "devin-cli": { name: "Agent" } },
  APIKEY_PROVIDERS: { openai: { name: "OpenAI" }, "devin-cli": { name: "Agent" } }, OAUTH_PROVIDERS: {}, FREE_PROVIDERS: { free: { name: "Free", noAuth: true } }, FREE_TIER_PROVIDERS: {},
  getProviderAlias: (id) => id, isOpenAICompatibleProvider: () => false, isAnthropicCompatibleProvider: () => false,
}));
vi.mock("@/shared/constants/models.js", () => ({ getModelsByProviderId: () => [{ id: "m", name: "Model" }], getModelKind: () => "llm" }));
vi.mock("@/lib/services/autoRouting.js", () => ({
  listAutoRoutingCandidates: async () => [{ id: "free/m", provider: "free" }],
  filterApprovedAutoCandidates: (candidates, eligible) => candidates.filter((candidate) => Number.isInteger(eligible?.[candidate.id])),
  isTextOnlyAutoRequest: (body) => !body.tools?.length && !(body.messages || []).some((message) => message.role === "tool" || message.tool_calls),
}));
vi.mock("@/sse/handlers/chat.js", () => ({ handleInspectorReplay: (...args) => state.dispatch(...args) }));
vi.mock("@/sse/services/model.js", () => ({ getModelInfo: async (value) => { const slash = value.indexOf("/"); return slash < 0 ? { provider: null, model: value } : { provider: value.slice(0, slash), model: value.slice(slash + 1) }; } }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => ({
  get(sql, [scope, key]) { const value = state.kv.get(`${scope}:${key}`); return value === undefined ? undefined : { value }; },
  run(sql, params) {
    const [scope, key, value] = params;
    const id = `${scope}:${key}`;
    if (sql.startsWith("INSERT OR IGNORE")) { if (!state.kv.has(id)) state.kv.set(id, value); }
    else if (sql.startsWith("INSERT")) state.kv.set(id, value);
    else if (sql.includes("json_extract")) {
      for (const [entry, json] of state.kv) if (entry.startsWith(`${scope}:`) && JSON.parse(json).createdAtMs < key) state.kv.delete(entry);
    } else if (sql.startsWith("DELETE")) state.kv.delete(id);
  },
  transaction(fn) { const previous = new Map(state.kv); try { return fn(); } catch (error) { state.kv = previous; throw error; } },
}) }));

import { POST as inspect } from "@/app/api/usage/request-details/[id]/inspect/route.js";
import { POST as replay } from "@/app/api/usage/request-details/[id]/replay/route.js";
const origin = "http://localhost:20127";
const body = () => ({ model: "openai/m", messages: [{ role: "system", content: "Help" }, { role: "user", content: "Hello" }], max_tokens: 32 });
function request(action, value, { token = "session-a", requestOrigin = origin, signal } = {}) {
  return new Request(`${origin}/api/usage/request-details/source-a/${action}`, { method: "POST", headers: { origin: requestOrigin, cookie: `auth_token=${token}`, "content-type": "application/json" }, ...(value ? { body: JSON.stringify(value) } : {}), signal });
}
const route = (id = "source-a") => ({ params: Promise.resolve({ id }) });
async function reveal(options) { const response = await inspect(request("inspect", null, options), route()); return { response, data: await response.json() }; }
async function submit(data, changes = {}, options, id = "source-a") {
  return replay(request("replay", { revealToken: data.revealToken, submissionId: "123e4567-e89b-42d3-a456-426614174000", body: data.draft, enabledSections: [], ...changes }, options), route(id));
}
beforeEach(() => {
  state.kv = new Map(); state.disabled = {};
  state.settings = { requireLogin: true, autoRoutingEnabled: true, autoRoutingEligible: { "free/m": 0 } };
  state.connections = [{ id: "connection", provider: "openai", isActive: true }, { id: "agent", provider: "devin-cli", isActive: true }];
  state.details = { "source-a": { id: "source-a", request: { endpoint: "/v1/chat/completions", body: body(), headers: { "X-Custom-Auth": "private-header-secret", authorization: "Bearer raw-secret" } }, providerResponse: { headers: { "X-Private": "private-response-secret" } } } };
  state.session.mockReset().mockImplementation(async (token) => token?.startsWith("session-") ? { authenticated: true, exp: Math.floor(Date.now() / 1000) + 3600, sub: "actor" } : null);
  state.dispatch.mockReset().mockImplementation(async () => Response.json({ choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
});

describe("request inspector authenticated API seam", () => {
  it("requires an actual authenticated session, login enabled, and exact same origin", async () => {
    expect((await reveal({ token: "fake" })).response.status).toBe(401);
    expect((await reveal({ requestOrigin: "https://evil.example" })).response.status).toBe(403);
    const missingOrigin = request("inspect"); missingOrigin.headers.delete("origin");
    expect((await inspect(missingOrigin, route())).status).toBe(403);
    state.session.mockResolvedValue({ authenticated: false, exp: Math.floor(Date.now() / 1000) + 1000 });
    expect((await reveal()).response.status).toBe(401);
    state.settings.requireLogin = false;
    expect((await reveal()).response.status).toBe(403);
    expect(state.dispatch).not.toHaveBeenCalled();
  });
  it("uses the HTTP Host when NextURL normalizes loopback, without allowing cross-origin requests", async () => {
    const localRequest = () => {
      const value = request("inspect", null, { requestOrigin: "http://127.0.0.1:20127" });
      value.headers.set("host", "127.0.0.1:20127");
      return value;
    };
    expect((await inspect(localRequest(), route())).status).toBe(200);
    const wrongPort = localRequest();
    wrongPort.headers.set("origin", "http://127.0.0.1:20128");
    expect((await inspect(wrongPort, route())).status).toBe(403);
    const crossSite = localRequest();
    crossSite.headers.set("sec-fetch-site", "cross-site");
    expect((await inspect(crossSite, route())).status).toBe(403);
    const forwarded = localRequest();
    forwarded.headers.set("origin", "https://evil.example");
    forwarded.headers.set("x-forwarded-host", "evil.example");
    forwarded.headers.set("x-forwarded-proto", "https");
    expect((await inspect(forwarded, route())).status).toBe(403);
  });
  it("reveals only one redacted detail with no-store and a locally configured non-agent catalog", async () => {
    const { response, data } = await reveal();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(data).toMatchObject({ endpoint: "/v1/chat/completions", format: "openai", replayable: true, draft: { ...body(), stream: false } });
    expect(JSON.stringify(data)).not.toMatch(/private-header-secret|raw-secret|private-response-secret/);
    expect(data.targets.map((target) => target.id)).toEqual(expect.arrayContaining(["openai/m", "free/m", "auto"]));
    expect(data.targets.some((target) => target.id.startsWith("devin-cli/"))).toBe(false);
  });
  it("keeps missing, truncated, media, and unsupported endpoint sources read-only", async () => {
    for (const requestValue of [{ endpoint: "/v1/chat/completions" }, { _truncated: true, _preview: "partial" }, { endpoint: "/v1/embeddings", body: body() }, { endpoint: "/v1/chat/completions", body: { ...body(), messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }] } }]) {
      state.details["source-a"].request = requestValue;
      const { data } = await reveal();
      expect(data.replayable).toBe(false); expect(data.revealToken).toBeNull(); expect(data.reasons.length).toBeGreaterThan(0);
    }
  });
  it("binds reveal authorization to session, source, completeness, and expiry", async () => {
    const { data } = await reveal();
    expect((await submit(data, {}, { token: "session-b" })).status).toBe(403);
    state.details["source-b"] = structuredClone(state.details["source-a"]);
    expect((await submit(data, {}, undefined, "source-b")).status).toBe(403);
    state.details["source-a"].request.body.messages[1].content = "Changed capture";
    expect((await submit(data)).status).toBe(403);
    state.details["source-a"].request.body = body();
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now + 11 * 60 * 1000);
    try { expect((await submit(data)).status).toBe(403); } finally { clock.mockRestore(); }
    expect(state.dispatch).not.toHaveBeenCalled();
  });
  it("enforces section locks, including independent system and conversation subsets", async () => {
    const { data } = await reveal();
    const changed = structuredClone(data.draft); changed.messages[0].content = "Different system";
    expect((await submit(data, { body: changed, enabledSections: ["messages"] })).status).toBe(400);
    changed.messages[0].content = "Help"; changed.messages[1].content = "Changed user";
    expect((await submit(data, { body: changed, enabledSections: ["system"] })).status).toBe(400);
    expect((await submit(data, { body: changed, enabledSections: ["messages"] })).status).toBe(200);
    expect(state.dispatch).toHaveBeenCalledTimes(1);
  });
  it("allows explicit removal of enabled optional fields, never removal of locked fields", async () => {
    state.details["source-a"].request.body.temperature = 0.4;
    const { data } = await reveal(); const candidate = { ...data.draft }; delete candidate.temperature;
    expect((await submit(data, { body: candidate })).status).toBe(400);
    expect((await submit(data, { body: candidate, enabledSections: ["parameters"] })).status).toBe(200);
  });
  it("revalidates enabled targets on send rather than trusting inspection or public model fallbacks", async () => {
    const { data } = await reveal();
    state.connections[0].isActive = false;
    expect((await submit(data)).status).toBe(400);
    state.connections[0].isActive = true; state.disabled = { openai: ["m"] };
    expect((await submit(data)).status).toBe(400);
    state.disabled = {};
    expect((await submit(data, { body: { ...data.draft, model: "public/unknown" }, enabledSections: ["model"] })).status).toBe(400);
    expect(state.dispatch).not.toHaveBeenCalled();
  });
  it("dispatches exactly once through the private wrapper without captured auth and never stores payloads", async () => {
    const { data } = await reveal();
    const response = await submit(data); const result = await response.json();
    expect(response.status).toBe(200); expect(result).toMatchObject({ status: 200, usage: { prompt_tokens: 3, completion_tokens: 2 } });
    const outbound = state.dispatch.mock.calls[0][0];
    expect(outbound.url).toBe("http://localhost/v1/chat/completions");
    expect(Object.fromEntries(outbound.headers)).toEqual({ accept: "application/json", "content-type": "application/json", "x-9r-cache": "false" });
    expect((await outbound.json()).stream).toBe(false);
    expect((await submit(data)).status).toBe(409); expect(state.dispatch).toHaveBeenCalledTimes(1);
    expect([...state.kv.values()].join("\n")).not.toMatch(/Hello|Help|session-a|private-header-secret|choices|messages/);
  });
  it("singleflights different submission ids in the same session and keeps durable consumed ids after failure", async () => {
    const { data } = await reveal(); let finish; let started;
    const waiting = new Promise((resolve) => { started = resolve; });
    state.dispatch.mockImplementationOnce(() => { started(); return new Promise((resolve) => { finish = resolve; }); });
    const first = submit(data); await waiting;
    expect((await submit(data, { submissionId: "123e4567-e89b-42d3-a456-426614174001" })).status).toBe(409);
    finish(Response.json({ error: { message: "upstream unavailable" } }, { status: 503 }));
    expect((await first).status).toBe(200); expect((await submit(data)).status).toBe(409); expect(state.dispatch).toHaveBeenCalledTimes(1);
  });
  it("does not leak thrown provider errors or retry a failed submission", async () => {
    const { data } = await reveal();
    state.dispatch.mockRejectedValue(new Error("private-provider-secret raw payload"));
    const failed = await submit(data); expect(failed.status).toBe(502);
    expect(JSON.stringify(await failed.json())).not.toContain("private-provider-secret");
    expect((await submit(data)).status).toBe(409); expect(state.dispatch).toHaveBeenCalledTimes(1);
  });
  it.each([["/v1/responses", "openai-responses", { model: "openai/m", instructions: "Help", input: "Hi", max_output_tokens: 32 }], ["/v1/messages", "claude", { model: "openai/m", system: "Help", messages: [{ role: "user", content: "Hi" }], max_tokens: 32 }]])("preserves %s wire format through dispatch", async (endpoint, format, wireBody) => {
    state.details["source-a"].request = { endpoint, body: wireBody };
    const { data } = await reveal(); expect(data.format).toBe(format);
    expect((await submit(data)).status).toBe(200);
    const outbound = state.dispatch.mock.calls[0][0]; expect(outbound.url).toBe(`http://localhost${endpoint}`); expect(await outbound.json()).toEqual({ ...wireBody, stream: false });
  });
});
