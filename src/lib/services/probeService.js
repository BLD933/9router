import { getSettings, getProviderNodeById, getProviderConnections } from "@/lib/db/index.js";
import { getModelMeta, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { getModelInfo } from "@/sse/services/model.js";
import { dispatchProviderChat } from "@/sse/handlers/chat.js";
import { createRequestTelemetry } from "./routingTelemetry.js";

const PROBE_TIMEOUT_MS = 30000;

function paidMetadata(value) {
  return value?.paid === true || value?.isPaid === true || value?.premier === true ||
    Number(value?.theosPerRequest) > 0;
}

function paidConfiguration(layers) {
  const headers = new Map();
  for (const layer of layers) {
    if (paidMetadata(layer)) return true;
    for (const source of [layer?.headers, layer?.customHeaders]) {
      for (const [name, value] of Object.entries(source || {})) headers.set(name.toLowerCase(), value);
    }
  }
  return Number(headers.get("x-deepai-code-theos")) > 0;
}

/** Manual only: use the normal credential/override/limiter path, never self-HTTP. */
export async function probeProviderModel({ provider, model, connectionId, force = false }) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const telemetry = createRequestTelemetry({ kind: "probe" });
  let canonicalProvider = provider;
  let canonicalModel = model;
  let reader;
  let drained = false;
  let timedOut = false;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const error = new Error("Probe timed out after 30 seconds");
      error.name = "TimeoutError";
      controller.abort(error);
      if (reader) void reader.cancel(error).catch(() => {});
      reject(error);
    }, PROBE_TIMEOUT_MS);
    timer.unref?.();
  });

  const execute = async () => {
    if (typeof provider !== "string" || !provider.trim() || typeof model !== "string" || !model.trim()) {
      throw new Error("Provider and model are required");
    }
    const resolved = await getModelInfo(`${provider}/${model}`);
    if (!resolved?.provider || !resolved.model) throw new Error("A provider model, not a combo, is required");
    canonicalProvider = resolved.provider;
    canonicalModel = resolved.model;
    const settings = await getSettings();
    if (settings.healthProbeSkipPaid !== false && force !== true) {
      const metadata = getModelMeta(PROVIDER_ID_TO_ALIAS[canonicalProvider] || canonicalProvider, canonicalModel);
      const node = await getProviderNodeById(canonicalProvider);
      const defaults = [settings.providerOverrides?.[node?.type], settings.providerOverrides?.[canonicalProvider], node, node?.providerSpecificData];
      const connections = await getProviderConnections({ provider: canonicalProvider, isActive: true });
      const eligible = connectionId ? connections.filter(connection => connection.id === connectionId) : connections;
      if (paidMetadata(metadata) || paidConfiguration(defaults) || eligible.some(connection => paidConfiguration([...defaults, connection.providerSpecificData]))) {
        return { provider: canonicalProvider, model: canonicalModel, skipped: true, reason: "Paid, premier, or Theos configuration; explicitly force the probe to allow charges" };
      }
    }
    controller.signal.throwIfAborted();
    const response = await dispatchProviderChat({
      provider: canonicalProvider, model: canonicalModel, connectionId,
      body: { model: `${canonicalProvider}/${canonicalModel}`, messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 16, stream: true },
      signal: controller.signal, telemetry,
    });
    controller.signal.throwIfAborted();
    reader = response.body?.getReader();
    if (reader) {
      while (!(await reader.read()).done) controller.signal.throwIfAborted();
      drained = true;
    }
    const attempt = telemetry.attempts.at(-1);
    return {
      provider: canonicalProvider, model: canonicalModel, connectionId: attempt?.connectionId || connectionId || "",
      requestId: telemetry.requestId, status: response.status,
      outcome: attempt?.outcome || (response.ok ? "success" : "error"),
      ttftMs: attempt?.ttftMs ?? null, durationMs: attempt?.durationMs ?? Date.now() - startedAt,
      ...(attempt?.errorSummary ? { error: attempt.errorSummary } : {}),
    };
  };

  try {
    return await Promise.race([execute(), deadline]);
  } catch (error) {
    return {
      provider: canonicalProvider, model: canonicalModel, connectionId: connectionId || "",
      requestId: telemetry.requestId, status: timedOut ? 504 : 502, outcome: "error",
      ttftMs: null, durationMs: Date.now() - startedAt,
      error: String(error?.message || "Probe failed").slice(0, 500),
    };
  } finally {
    clearTimeout(timer);
    if (reader) {
      if (!drained) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
