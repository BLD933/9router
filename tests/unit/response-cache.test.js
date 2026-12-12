import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqlJsAdapter } from "@/lib/db/adapters/sqljsAdapter.js";
import { TABLES, buildCreateTableSql } from "@/lib/db/schema.js";

const state = vi.hoisted(() => ({ db: null }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => state.db }));
import { lookupResponseCache, storeResponseCache, createCachedResponse } from "@/lib/services/responseCache.js";

let dir;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-cache-"));
  state.db = await createSqlJsAdapter(path.join(dir, "test.sqlite"));
  state.db.exec(buildCreateTableSql("responseCache", TABLES.responseCache));
});
beforeEach(() => state.db.exec("DELETE FROM responseCache"));
afterEach(() => vi.restoreAllMocks());
afterAll(() => { state.db?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const args = { body: { model: "openai/model", messages: [{ role: "user", content: "hello" }], stream: false }, apiKey: "caller-a", endpoint: "/v1/chat/completions" };
const answer = { choices: [{ message: { role: "assistant", content: "private answer" } }], usage: { prompt_tokens: 2, completion_tokens: 3 } };

describe("authorized opt-in response cache", () => {
  it("bypasses by default and lets an explicit false override the global setting", async () => {
    expect(await lookupResponseCache(args)).toMatchObject({ status: "bypass", key: null, cached: null });
    expect(await lookupResponseCache({ ...args, enabled: true, header: "false" })).toMatchObject({ status: "bypass", key: null });
  });
  it("never caches streaming or implicitly streaming requests", async () => {
    for (const stream of [true, undefined]) {
      expect(await lookupResponseCache({ ...args, body: { ...args.body, stream }, enabled: true, header: "true" })).toMatchObject({ status: "bypass", key: null });
    }
  });
  it("replays a complete opted-in JSON result without consuming the original response", async () => {
    const miss = await lookupResponseCache({ ...args, header: "true" });
    expect(miss).toMatchObject({ status: "miss", cached: null });
    const response = Response.json(answer, { headers: { "set-cookie": "secret=value" } });
    await storeResponseCache({ key: miss.key, response, provider: "openai", model: "model" });
    expect(await response.json()).toEqual(answer);
    const hit = await lookupResponseCache({ ...args, header: "true" });
    const replay = createCachedResponse(hit.cached);
    expect(replay.headers.get("x-9r-cache")).toBe("hit");
    expect(replay.headers.has("set-cookie")).toBe(false);
    expect(await replay.json()).toEqual(answer);
  });
  it("isolates cache entries by caller authorization and endpoint", async () => {
    const miss = await lookupResponseCache({ ...args, enabled: true });
    await storeResponseCache({ key: miss.key, response: Response.json(answer) });
    expect((await lookupResponseCache({ ...args, enabled: true })).cached).not.toBeNull();
    expect((await lookupResponseCache({ ...args, enabled: true, apiKey: "caller-b" })).cached).toBeNull();
    expect((await lookupResponseCache({ ...args, enabled: true, endpoint: "/v1/responses" })).cached).toBeNull();
  });
  it("expires each entry at its configured TTL", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const miss = await lookupResponseCache({ ...args, enabled: true });
    await storeResponseCache({ key: miss.key, response: Response.json(answer), ttlMs: 50 });
    Date.now.mockReturnValue(now + 49);
    expect((await lookupResponseCache({ ...args, enabled: true })).cached).not.toBeNull();
    Date.now.mockReturnValue(now + 50);
    expect((await lookupResponseCache({ ...args, enabled: true })).cached).toBeNull();
  });
  it("does not persist failed or event-stream responses", async () => {
    const miss = await lookupResponseCache({ ...args, enabled: true });
    await storeResponseCache({ key: miss.key, response: Response.json({ error: "failed" }, { status: 500 }) });
    expect((await lookupResponseCache({ ...args, enabled: true })).cached).toBeNull();
    await storeResponseCache({ key: miss.key, response: new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }) });
    expect((await lookupResponseCache({ ...args, enabled: true })).cached).toBeNull();
  });
});
