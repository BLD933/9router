import { describe, expect, it } from "vitest";
import {
  assertInspectorRawLocks, inspectorSystemPrompts, inspectorValuesEqual,
  readInspectorSection, replaceInspectorSection,
} from "../../src/app/(dashboard)/dashboard/usage/components/requestInspectorEditor.js";

const original = {
  model: "openai/example", stream: false, max_tokens: 128, temperature: 0.2,
  messages: [
    { role: "system", content: "Readable policy\nSecond line" },
    { role: "user", content: "Hello" },
    { role: "developer", content: "Developer policy" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"Paris"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "Sunny" },
  ],
  tools: [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }],
};

describe("request inspector editor section boundaries", () => {
  it("shows readable system and developer prompt strings, excluding user and tool history", () => {
    expect(inspectorSystemPrompts(original).map((prompt) => prompt.text)).toEqual(["Readable policy\nSecond line", "Developer policy"]);
    expect(readInspectorSection(original, "openai", "messages").messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
  });

  it("edits system independently while retaining locked history positions and original data", () => {
    const system = readInspectorSection(original, "openai", "system");
    system.messages[0].content = "New policy";
    const next = replaceInspectorSection(original, "openai", "system", system);
    expect(next.messages[0].content).toBe("New policy");
    expect(next.messages[1]).toEqual(original.messages[1]);
    expect(next.messages[3]).toEqual(original.messages[3]);
    expect(next.messages[4]).toEqual(original.messages[4]);
    expect(original.messages[0].content).toBe("Readable policy\nSecond line");
    expect(() => assertInspectorRawLocks(original, next, "openai", ["system"])).not.toThrow();
    expect(() => assertInspectorRawLocks(original, next, "openai", ["messages"])).toThrow(/system/);
  });

  it("allows manual tool-result edits but never moves or executes tool calls", () => {
    const history = readInspectorSection(original, "openai", "messages");
    history.messages[2].content = "Manually supplied result";
    const next = replaceInspectorSection(original, "openai", "messages", history);
    expect(next.messages[4].content).toBe("Manually supplied result");
    expect(next.messages[3].tool_calls).toEqual(original.messages[3].tool_calls);
    expect(next.messages[2]).toEqual(original.messages[2]);
    expect(() => assertInspectorRawLocks(original, next, "openai", ["messages"])).not.toThrow();
  });

  it("explicitly removes a section and restores it without changing locked sections", () => {
    const removed = replaceInspectorSection(original, "openai", "system", {});
    expect(removed.messages).toEqual(original.messages.filter((message) => !["system", "developer"].includes(message.role)));
    expect(() => assertInspectorRawLocks(original, removed, "openai", ["system"])).not.toThrow();
    const restored = replaceInspectorSection(removed, "openai", "system", readInspectorSection(original, "openai", "system"), original);
    expect(readInspectorSection(restored, "openai", "system")).toEqual(readInspectorSection(original, "openai", "system"));
    expect(readInspectorSection(restored, "openai", "messages")).toEqual(readInspectorSection(original, "openai", "messages"));
    expect(restored).toEqual(original);
    const noTools = replaceInspectorSection(original, "openai", "tools", {});
    expect(noTools).not.toHaveProperty("tools");
    expect(() => assertInspectorRawLocks(original, noTools, "openai", ["tools"])).not.toThrow();
    expect(() => assertInspectorRawLocks(original, noTools, "openai", [])).toThrow(/tools/);
  });

  it("blocks raw changes to locked or newly introduced parameters and target", () => {
    expect(() => assertInspectorRawLocks(original, { ...original, model: "other" }, "openai", [])).toThrow(/model/);
    expect(() => assertInspectorRawLocks(original, { ...original, temperature: 1 }, "openai", ["model"])).toThrow(/parameters/);
    expect(() => assertInspectorRawLocks(original, { ...original, extra_parameter: true }, "openai", [])).toThrow(/parameters/);
    expect(() => assertInspectorRawLocks(original, { ...original, model: "other" }, "openai", ["model"])).not.toThrow();
    expect(() => assertInspectorRawLocks(original, [], "openai", [])).toThrow(/JSON object/);
  });

  it("compares reordered object keys semantically while preserving array order", () => {
    expect(inspectorValuesEqual({ a: 1, b: { c: 2 } }, { b: { c: 2 }, a: 1 })).toBe(true);
    expect(inspectorValuesEqual([1, 2], [2, 1])).toBe(false);
    expect(() => assertInspectorRawLocks(original, JSON.parse(JSON.stringify(original)), "openai", [])).not.toThrow();
  });

  it("prevents structured editors writing fields or message roles owned by another section", () => {
    expect(() => replaceInspectorSection(original, "openai", "tools", { model: "other" })).toThrow(/does not belong/);
    expect(() => replaceInspectorSection(original, "openai", "system", { messages: [{ role: "user", content: "wrong section" }] })).toThrow(/system\/developer/);
    expect(() => replaceInspectorSection(original, "openai", "tools", [])).toThrow(/JSON object/);
  });

  it("splits Responses instructions and system input from history", () => {
    const body = { model: "openai/example", instructions: "Top-level policy", input: [{ role: "system", content: "Input policy" }, { role: "user", content: "Hi" }], max_output_tokens: 64, stream: false };
    const section = readInspectorSection(body, "openai-responses", "system");
    expect(section.instructions).toBe("Top-level policy");
    expect(section.input).toEqual([body.input[0]]);
    const next = replaceInspectorSection(body, "openai-responses", "system", { ...section, instructions: "Updated" });
    expect(next.input).toEqual(body.input);
    expect(() => assertInspectorRawLocks(body, next, "openai-responses", ["system"])).not.toThrow();
  });

  it("keeps Claude system text blocks separate from conversation", () => {
    const body = { model: "claude/example", system: [{ type: "text", text: "Policy" }], messages: [{ role: "user", content: "Hi" }], max_tokens: 64, stream: false };
    expect(inspectorSystemPrompts(body)[0].text).toBe("Policy");
    const next = replaceInspectorSection(body, "claude", "system", { system: "Changed" });
    expect(next.messages).toEqual(body.messages);
    expect(() => assertInspectorRawLocks(body, next, "claude", ["system"])).not.toThrow();
  });
});
