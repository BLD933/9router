import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));
const { BaseExecutor } = await import("../../open-sse/executors/base.js");
const { validateProviderQuirks } = await import("../../open-sse/services/providerQuirks.js");

const makeExecutor = (provider = "test", config = {}) => new BaseExecutor(provider, {
  baseUrl: "https://unit.invalid/chat", ...config,
});
const execute = (executor, overrides = {}) => executor.execute({
  model: "model", body: { messages: [], temperature: 0.5 }, stream: false,
  credentials: { apiKey: "secret" }, ...overrides,
});
const sentHeaders = (index = 0) => new Headers(fetchMock.mock.calls[index][1].headers);
const sentBody = (index = 0) => JSON.parse(fetchMock.mock.calls[index][1].body);
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ status: 200, headers: new Headers() });
});

describe("provider quirks at the executor request boundary", () => {
  it("sets raw api-key auth, removing Authorization case-insensitively", async () => {
    const executor = makeExecutor();
    executor.buildHeaders = () => ({ authorization: "old", AUTHORIZATION: "also-old" });
    await execute(executor, { providerOverrides: { authHeader: { header: "api-key", scheme: "raw" } } });
    expect(sentHeaders().get("api-key")).toBe("secret");
    expect(sentHeaders().has("authorization")).toBe(false);
  });

  it("uses node auth and custom headers over provider defaults and legacy headers", async () => {
    await execute(makeExecutor(), {
      credentials: { apiKey: "node-secret", providerSpecificData: {
        authHeader: { header: "Api-Key", scheme: "bearer" },
        customHeaders: { "x-mode": "node" },
      } },
      providerOverrides: {
        headers: { "X-Mode": "legacy", "X-Legacy": "kept" },
        authHeader: { header: "Authorization", scheme: "raw" },
        customHeaders: { "X-MODE": "type" },
      },
    });
    expect(sentHeaders().get("api-key")).toBe("Bearer node-secret");
    expect(sentHeaders().has("authorization")).toBe(false);
    expect(sentHeaders().get("x-mode")).toBe("node");
    expect(sentHeaders().get("x-legacy")).toBe("kept");
    expect(Object.keys(fetchMock.mock.calls[0][1].headers).filter((key) => key.toLowerCase() === "x-mode")).toHaveLength(1);
  });

  it("retains native Anthropic authentication when no explicit quirks are configured", async () => {
    await execute(makeExecutor("anthropic-compatible-unit"));
    expect(sentHeaders().get("x-api-key")).toBe("secret");
    expect(sentHeaders().get("anthropic-version")).toBeTruthy();
    expect(sentHeaders().has("authorization")).toBe(false);
  });

  it("applies node body injection and stripping after subclass transformations", async () => {
    const executor = makeExecutor();
    executor.transformRequest = (_model, body) => ({ ...body, subclass: true, unwanted: "generated" });
    const body = { messages: [], temperature: 0.5 };
    await execute(executor, {
      body,
      providerOverrides: { bodyOverrides: { inject: { temperature: 0.1, typeOnly: true }, strip: ["restored"] } },
      credentials: { apiKey: "secret", providerSpecificData: {
        bodyOverrides: { inject: { temperature: 0.9, restored: "node" }, strip: ["unwanted", "subclass"] },
      } },
    });
    expect(sentBody()).toEqual({ messages: [], temperature: 0.9, typeOnly: true, restored: "node" });
    expect(body).toEqual({ messages: [], temperature: 0.5 });
  });

  it("does not leak quirks across concurrent calls on one executor", async () => {
    const executor = makeExecutor();
    await Promise.all([
      execute(executor, { providerOverrides: { customHeaders: { "X-Call": "first" }, bodyOverrides: { inject: { custom: true } } } }),
      execute(executor),
    ]);
    expect(sentHeaders(0).get("x-call")).toBe("first");
    expect(sentHeaders(1).has("x-call")).toBe(false);
    expect(sentBody(1)).toEqual({ messages: [], temperature: 0.5 });
  });
});

describe("provider quirks validation", () => {
  it.each([
    { authHeader: { header: "api-key", scheme: "unknown" } },
    { authHeader: { header: "api-key\r\nInjected", scheme: "raw" } },
    { customHeaders: { "X-Test": "safe\r\nInjected: yes" } },
    { customHeaders: { Host: "attacker.invalid" } },
    { customHeaders: { Authorization: "secret" } },
    { customHeaders: { "X-Test": "a", "x-test": "b" } },
    { customHeaders: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`X-${i}`, "v"])) },
    { customHeaders: { "X-Large": "é".repeat(5000) } },
    { bodyOverrides: { inject: JSON.parse('{"nested":{"__proto__":{"polluted":true}}}') } },
    { bodyOverrides: { strip: ["constructor"] } },
  ])("rejects unsafe configuration %#", (value) => {
    expect(validateProviderQuirks(value).error).toBeTruthy();
    expect({}.polluted).toBeUndefined();
  });

  it("accepts safe raw auth and bounded request overrides", () => {
    const result = validateProviderQuirks({
      authHeader: { header: "api-key", scheme: "raw" },
      customHeaders: { "X-DeepAI-Code-Theos": "8" },
      bodyOverrides: { inject: { custom: { enabled: true } }, strip: ["temperature"] },
    });
    expect(result.error).toBeUndefined();
    expect(result.value.authHeader).toEqual({ header: "api-key", scheme: "raw" });
    expect(result.value.bodyOverrides.strip).toEqual(["temperature"]);
  });

  it("rejects an API key mistakenly used as the auth header name", () => {
    const pastedKey = "sk-" + "a".repeat(64);
    const result = validateProviderQuirks({ authHeader: { header: pastedKey, scheme: "bearer" } });
    expect(result.error).toMatch(/looks like an API key/);
    expect(result.error).not.toContain(pastedKey);
    expect(validateProviderQuirks({ authHeader: { header: "a".repeat(67), scheme: "raw" } }).error).toMatch(/looks like an API key/);
    expect(validateProviderQuirks({ customHeaders: { [pastedKey]: "x" } }).error).toMatch(/looks like an API key/);
  });

  it("ignores a stored secret-like auth header and keeps default Authorization", async () => {
    const executor = makeExecutor();
    executor.buildHeaders = () => ({ Authorization: "Bearer node-secret" });
    const pastedKey = "sk-" + "b".repeat(64);
    await execute(executor, { credentials: { apiKey: "node-secret", providerSpecificData: { authHeader: { header: pastedKey, scheme: "bearer" } } } });
    const headers = sentHeaders();
    expect(headers.get("authorization")).toBe("Bearer node-secret");
    expect([...headers.keys()].some((name) => name.toLowerCase().startsWith("sk-"))).toBe(false);
  });
});
