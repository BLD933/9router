import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqlJsAdapter } from "@/lib/db/adapters/sqljsAdapter.js";
import { TABLES, buildCreateTableSql } from "@/lib/db/schema.js";

const state = vi.hoisted(() => ({ db: null }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => state.db }));
import { recordAttempt } from "@/lib/db/repos/analyticsRepo.js";
import { reserveRateLimit, setCooldown } from "@/lib/db/repos/rateLimitRepo.js";
import { resolveRoutingOrder } from "@/lib/services/routingOrder.js";
import { handleComboChat } from "../../open-sse/services/combo.js";

let dir;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-routing-"));
  state.db = await createSqlJsAdapter(path.join(dir, "test.sqlite"));
  for (const [name, def] of Object.entries(TABLES)) state.db.exec(buildCreateTableSql(name, def));
});
beforeEach(() => {
  for (const name of ["requestAttempts", "requestHourly", "rateLimitUsage", "rateLimitCooldowns", "providerConnections"]) state.db.exec(`DELETE FROM ${name}`);
});
afterAll(() => { state.db?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const log = { info() {}, warn() {}, error() {}, debug() {} };
let sequence = 0;
async function measure(model, { ttftMs = 100, durationMs = 1000, outcome = "success" } = {}) {
  await recordAttempt({ requestId: `routing-${++sequence}`, provider: "openai", model, ordinal: 1, outcome, status: outcome === "success" ? 200 : 500, ttftMs, durationMs });
}
async function choose(models, strategy, budgets = {}) {
  const response = await handleComboChat({
    body: { messages: [{ role: "user", content: "hello" }], stream: false },
    models, comboName: `test-${strategy}`, comboStrategy: strategy, log,
    resolveRoutingOrder: members => resolveRoutingOrder({ models: members, strategy, budgets }),
    handleSingleModel: async (_body, model) => Response.json({ choices: [{ message: { role: "assistant", content: model } }] }),
  });
  return (await response.json()).choices[0].message.content;
}

describe("metric-based combo selection", () => {
  it("uses first-byte latency rather than total latency for fastest-ttft", async () => {
    await measure("quick-first", { ttftMs: 20, durationMs: 2000 });
    await measure("quick-total", { ttftMs: 200, durationMs: 300 });
    expect(await choose(["openai/quick-total", "openai/quick-first"], "fastest-ttft")).toBe("openai/quick-first");
  });
  it("uses total latency for lowest-latency", async () => {
    await measure("low-ttft", { ttftMs: 20, durationMs: 2000 });
    await measure("low-total", { ttftMs: 200, durationMs: 300 });
    expect(await choose(["openai/low-ttft", "openai/low-total"], "lowest-latency")).toBe("openai/low-total");
  });
  it("prefers reliable output and breaks success-rate ties by TTFT", async () => {
    await measure("flaky", { ttftMs: 1 });
    await measure("flaky", { outcome: "error" });
    await measure("reliable-slow", { ttftMs: 200 });
    await measure("reliable-fast", { ttftMs: 30 });
    expect(await choose(["openai/flaky", "openai/reliable-slow", "openai/reliable-fast"], "highest-success-rate")).toBe("openai/reliable-fast");
  });
  it("samples an unmeasured member without starving the measured winner", async () => {
    await measure("exploration-winner", { ttftMs: 10 });
    const models = ["openai/exploration-winner", "openai/exploration-new"];
    const selected = [];
    for (let i = 0; i < 6; i++) selected.push(await choose(models, "fastest-ttft"));
    expect(selected).toEqual([models[1], models[0], models[0], models[0], models[0], models[1]]);
  });
  it("deprioritizes cooldowns and exhausted budgets", async () => {
    await setCooldown({ provider: "openai", model: "cooling", expiresAtMs: Date.now() + 120000 });
    const budgets = { "openai/exhausted": { rpm: 1 } };
    await reserveRateLimit({ provider: "openai", model: "exhausted", budgets });
    expect(await choose(["openai/cooling", "openai/exhausted", "openai/available"], "rate-limit-aware", budgets)).toBe("openai/available");
  });
  it("tries the earliest recovering member when every member is cooling", async () => {
    await setCooldown({ provider: "openai", model: "later", expiresAtMs: Date.now() + 120000 });
    await setCooldown({ provider: "openai", model: "sooner", expiresAtMs: Date.now() + 30000 });
    expect(await choose(["openai/later", "openai/sooner"], "rate-limit-aware")).toBe("openai/sooner");
  });
  it("never lets a routing callback inject an unconfigured target", async () => {
    const response = await handleComboChat({
      body: { messages: [{ role: "user", content: "hello" }], stream: false },
      models: ["openai/allowed"], comboStrategy: "fastest-ttft", log,
      resolveRoutingOrder: async () => ["openai/outside"],
      handleSingleModel: async (_body, model) => Response.json({ choices: [{ message: { content: model } }] }),
    });
    expect((await response.json()).choices[0].message.content).toBe("openai/allowed");
  });
});
