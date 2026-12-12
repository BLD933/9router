import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqlJsAdapter } from "@/lib/db/adapters/sqljsAdapter.js";
import { TABLES, buildCreateTableSql } from "@/lib/db/schema.js";

const state = vi.hoisted(() => ({ db: null }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => state.db }));
import { createRequestTelemetry, createAttemptObserver } from "@/lib/services/routingTelemetry.js";
import { getRateLimits } from "@/lib/db/repos/rateLimitRepo.js";
import { observeResponseBody } from "../../open-sse/utils/attemptTelemetry.js";

let dir;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-telemetry-"));
  state.db = await createSqlJsAdapter(path.join(dir, "test.sqlite"));
  for (const [name, def] of Object.entries(TABLES)) state.db.exec(buildCreateTableSql(name, def));
});
beforeEach(() => {
  for (const name of ["requestAttempts", "requestHourly", "rateLimitUsage", "rateLimitCooldowns"]) state.db.exec(`DELETE FROM ${name}`);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => { state.db?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const scope = { provider: "openai", model: "model", connectionId: "account" };
const body = { messages: [{ role: "user", content: "hello" }] };
async function start(extra = {}) {
  const telemetry = createRequestTelemetry();
  const observer = await createAttemptObserver({ telemetry, ...scope, body, ...extra })();
  return { telemetry, observer };
}

describe("request attempt lifecycle", () => {
  it("measures first-byte and full completion separately, normalizes usage, and finishes once", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { telemetry, observer } = await start();
    await observer.headers(Response.json({}));
    expect(telemetry.attempts).toEqual([]);
    Date.now.mockReturnValue(now + 40);
    observer.firstByte();
    Date.now.mockReturnValue(now + 80);
    observer.firstByte();
    observer.usage({ input_tokens: 11, output_tokens: 7 }, true);
    Date.now.mockReturnValue(now + 250);
    expect(observer.finish()).toMatchObject({ ...scope, outcome: "success", ttftMs: 40, durationMs: 250, promptTokens: 11, completionTokens: 7 });
    observer.finish({ outcome: "error", status: 500 });
    expect(telemetry.attempts.map(event => event.outcome)).toEqual(["success"]);
    await vi.waitFor(async () => {
      expect((await getRateLimits(scope)).usage[0]).toMatchObject({ rpm: 1, tpm: 18 });
    });
  });
  it("allocates fallback ordinals by start order rather than completion order", () => {
    const telemetry = createRequestTelemetry({ requestId: "fallback" });
    const first = telemetry.start({ ...scope, model: "first" });
    const second = telemetry.start({ ...scope, model: "second" });
    second.finish({ outcome: "success" });
    first.finish({ outcome: "error", status: 429 });
    expect(telemetry.attempts.map(event => [event.model, event.ordinal, event.requestId])).toEqual([["second", 2, "fallback"], ["first", 1, "fallback"]]);
  });
  it("records budget denial without reserving another upstream request", async () => {
    const telemetry = createRequestTelemetry();
    const factory = createAttemptObserver({ telemetry, ...scope, body, budgets: { "openai/model": { rpm: 1 } } });
    const first = await factory();
    first.usage({}, true);
    first.finish();
    expect(await factory()).toMatchObject({ allowed: false, reason: "rpm" });
    expect(telemetry.attempts.map(event => event.status)).toEqual([200, 429]);
    expect((await getRateLimits(scope)).usage[0].rpm).toBe(1);
  });
  it("distinguishes empty, failed, and client-cancelled responses", async () => {
    const empty = await start();
    expect(empty.observer.finish()).toMatchObject({ outcome: "empty", status: 200 });
    const failed = await start();
    failed.observer.usage(null, false, { message: "upstream failed" });
    expect(failed.observer.finish()).toMatchObject({ outcome: "error", status: 502, errorSummary: "upstream failed" });
    const cancelled = await start();
    expect(cancelled.observer.finish({ outcome: "cancelled", status: 499 })).toMatchObject({ outcome: "cancelled", status: 499 });
  });
  it("honors numeric Retry-After and marks probe deadlines as errors", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { observer } = await start();
    await observer.headers(new Response("busy", { status: 429, headers: { "retry-after": "15" } }));
    expect((await getRateLimits(scope)).cooldowns[0]).toMatchObject({ expiresAtMs: now + 15000, source: "retry-after" });
    const controller = new AbortController();
    const timeout = await start({ model: "deadline", signal: controller.signal });
    controller.abort(new DOMException("deadline", "TimeoutError"));
    expect(timeout.observer.finish({ outcome: "cancelled", status: 499 })).toMatchObject({ outcome: "error", status: 504, errorSummary: "Probe timed out" });
  });
  it("observes consumption without eagerly reading and propagates cancellation upstream", async () => {
    let source;
    const cancel = vi.fn();
    const bytes = new TextEncoder().encode("data: hello\n\n");
    const response = new Response(new ReadableStream({ start(controller) { source = controller; }, cancel }));
    const onChunk = vi.fn();
    const onDone = vi.fn();
    const onCancel = vi.fn();
    const observed = observeResponseBody(response, { onChunk, onDone, onCancel });
    source.enqueue(bytes);
    await Promise.resolve();
    expect(onChunk).not.toHaveBeenCalled();
    const reader = observed.body.getReader();
    expect((await reader.read()).value).toEqual(bytes);
    expect(onChunk).toHaveBeenCalledTimes(1);
    await reader.cancel("client stopped");
    expect(onCancel).toHaveBeenCalledWith("client stopped");
    expect(cancel).toHaveBeenCalledWith("client stopped");
    expect(onDone).not.toHaveBeenCalled();
  });
});
