import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ settings: vi.fn(), node: vi.fn(), connections: vi.fn(), metadata: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/lib/db/index.js", () => ({ getSettings: state.settings, getProviderNodeById: state.node, getProviderConnections: state.connections }));
vi.mock("open-sse/config/providerModels.js", () => ({ getModelMeta: state.metadata, PROVIDER_ID_TO_ALIAS: { p: "p" } }));
vi.mock("@/sse/services/model.js", () => ({ getModelInfo: async value => ({ provider: value.slice(0, value.indexOf("/")), model: value.slice(value.indexOf("/") + 1) }) }));
vi.mock("@/sse/handlers/chat.js", () => ({ dispatchProviderChat: state.dispatch }));
import { probeProviderModel } from "@/lib/services/probeService.js";

beforeEach(() => {
  vi.resetAllMocks();
  state.settings.mockResolvedValue({ healthProbeSkipPaid: true });
  state.node.mockResolvedValue(null);
  state.connections.mockResolvedValue([]);
  state.metadata.mockReturnValue(null);
  state.dispatch.mockImplementation(async () => new Response("OK"));
});
afterEach(() => vi.useRealTimers());

const probe = extra => probeProviderModel({ provider: "p", model: "m", ...extra });

describe("manual provider probes", () => {
  it.each([{ paid: true }, { isPaid: true }, { premier: true }, { theosPerRequest: 8 }])("does not make a chargeable request for declared paid metadata %j", async metadata => {
    state.metadata.mockReturnValue(metadata);
    expect(await probe()).toMatchObject({ provider: "p", model: "m", skipped: true });
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it("skips chargeable Theos headers on an eligible account, case-insensitively", async () => {
    state.connections.mockResolvedValue([{ id: "paid", providerSpecificData: { customHeaders: { "X-DeepAI-Code-Theos": "8" } } }]);
    expect((await probe()).skipped).toBe(true);
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it("honors a node's free Theos override instead of its paid provider-type default", async () => {
    state.settings.mockResolvedValue({ providerOverrides: { "openai-compatible": { customHeaders: { "X-DeepAI-Code-Theos": "8" } } } });
    state.node.mockResolvedValue({ type: "openai-compatible", providerSpecificData: { customHeaders: { "x-deepai-code-theos": "0" } } });
    expect(await probe()).toMatchObject({ status: 200, outcome: "success" });
  });

  it("requires explicit charge permission and consumes the complete returned stream", async () => {
    state.metadata.mockReturnValue({ premier: true });
    let finished = false;
    let sent = false;
    const upstream = new ReadableStream({
      pull(controller) {
        if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode("OK")); }
        else { finished = true; controller.close(); }
      },
    });
    state.dispatch.mockResolvedValue(new Response(upstream));
    expect(await probe({ force: true })).toMatchObject({ status: 200, outcome: "success" });
    expect(finished).toBe(true);
    expect(upstream.locked).toBe(false);
  });

  it("aborts and cancels a stalled upstream instead of holding the probe open", async () => {
    vi.useFakeTimers();
    let aborted = false;
    let cancelled = false;
    state.dispatch.mockImplementation(async ({ signal }) => {
      signal.addEventListener("abort", () => { aborted = true; });
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    });
    const result = probe();
    await vi.advanceTimersByTimeAsync(30000);
    expect(await result).toMatchObject({ status: 504, outcome: "error" });
    expect(aborted).toBe(true);
    expect(cancelled).toBe(true);
  });

  it("never dispatches late work after the metadata lookup has timed out", async () => {
    vi.useFakeTimers();
    let releaseSettings;
    state.settings.mockImplementation(() => new Promise(resolve => { releaseSettings = resolve; }));
    const result = probe();
    await vi.advanceTimersByTimeAsync(30000);
    expect((await result).status).toBe(504);
    releaseSettings({});
    await vi.advanceTimersByTimeAsync(0);
    expect(state.dispatch).not.toHaveBeenCalled();
  });
});
