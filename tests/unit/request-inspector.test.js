import { describe, expect, it } from "vitest";
import { redactInspectorValue, validateInspectorDraft, inspectorSections } from "@/lib/services/requestInspector.js";

const chat = () => ({ model: "openai/gpt-4.1", messages: [{ role: "system", content: "Be helpful" }, { role: "user", content: "Hi" }], max_tokens: 64 });

describe("request inspector browser-safe draft seam", () => {
  it("redacts credential keys and embedded credential strings recursively without changing source", () => {
    const input = { headers: { Authorization: "Bearer abc", "Set-Cookie": "session=secret" }, nested: [{ accessToken: "secret", text: "Use sk-proj-abcdefghijklmnopqrstuvwxyz123456 and Bearer abcdefghijklmnop" }], url: "https://alice:secret@example.com/?api_key=hidden" };
    const safe = redactInspectorValue(input);
    expect(safe.headers.Authorization).toBe("[REDACTED]");
    expect(safe.nested[0].accessToken).toBe("[REDACTED]");
    expect(JSON.stringify(safe)).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(safe.url).not.toContain("alice:secret");
    expect(safe.url).not.toContain("hidden");
    expect(input.nested[0].accessToken).toBe("secret");
  });

  it("keeps complete chat/tool history shape and forces only non-streaming", () => {
    const body = { ...chat(), stream: true, tools: [{ type: "function", function: { name: "weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }], messages: [...chat().messages, { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"Paris"}' } }] }, { role: "tool", tool_call_id: "call_1", content: "sunny" }] };
    expect(validateInspectorDraft(body, "openai")).toMatchObject({ valid: true, errors: [], body: { ...body, stream: false } });
    expect(body.stream).toBe(true);
    expect(inspectorSections(body, "openai").model).toEqual(["model"]);
    expect(inspectorSections(body, "openai").system).toEqual(["messages"]);
    expect(inspectorSections(body, "openai").messages).toEqual(["messages"]);
    expect(inspectorSections(body, "openai").tools).toEqual(expect.arrayContaining(["tools"]));
  });

  it.each([
    ["openai-responses", { model: "openai/m", instructions: "Help", input: [{ role: "user", content: [{ type: "input_text", text: "Hi" }] }, { type: "function_call", call_id: "c1", name: "search", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "done" }], tools: [{ type: "function", name: "search", parameters: { type: "object" } }], max_output_tokens: 32 }],
    ["claude", { model: "anthropic/m", system: [{ type: "text", text: "Help" }], messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "search", input: { q: "x" } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "done" }] }] }], tools: [{ name: "search", input_schema: { type: "object" } }], max_tokens: 32 }],
  ])("validates %s without translating wire format", (format, body) => {
    expect(validateInspectorDraft(body, format)).toMatchObject({ valid: true, body: { ...body, stream: false } });
  });

  it.each([
    { ...chat(), messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }] },
    { ...chat(), base_url: "https://evil.example" },
    { ...chat(), api_key: "secret" },
    { ...chat(), tools: [{ type: "web_search" }] },
    { ...chat(), max_tokens: 16385 },
    { ...chat(), n: 2 },
    { ...chat(), messages: [{ role: "user", content: "[REDACTED]" }] },
    { ...chat(), messages: [{ role: "tool", content: "orphan result" }] },
    { ...chat(), model: "https://evil.example/model" },
  ])("rejects unsafe or unsupported public draft", body => {
    const result = validateInspectorDraft(body, "openai");
    expect(result.valid).toBe(false);
    expect(result.body).toBeNull();
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("flags uncertain embedded secrets for review without claiming automatic redaction", () => {
    const body = { ...chat(), messages: [{ role: "user", content: "password might be hunter2" }] };
    expect(validateInspectorDraft(body, "openai").warnings.length).toBeGreaterThan(0);
  });
  it("redacts custom credential header values and their echoes without revealing generic tokens", () => {
    const input = { request: { headers: { "X-Unusual-Header": "opaque-custom-secret" }, body: { messages: [{ role: "user", content: "Echo opaque-custom-secret" }] } }, token: "generic-secret", response: { error: "opaque-custom-secret" } };
    const safe = redactInspectorValue(input);
    expect(safe.request.headers["X-Unusual-Header"]).toBe("[REDACTED]");
    expect(safe.token).toBe("[REDACTED]");
    expect(safe.request.body.messages[0].content).toBe("Echo [REDACTED]");
    expect(safe.response.error).toBe("[REDACTED]");
  });

  it("keeps scalar Responses input out of the independent system lock", () => {
    expect(inspectorSections({ instructions: "Help", input: "Hi" }, "openai-responses")).toMatchObject({ system: ["instructions"], messages: ["input"] });
  });

  it("permits configured colon-suffixed model ids without permitting routing URLs", () => {
    expect(validateInspectorDraft({ ...chat(), model: "openrouter/model:free" }, "openai").valid).toBe(true);
  });
});
