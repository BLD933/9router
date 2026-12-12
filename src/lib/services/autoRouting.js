import { getProviderConnections } from "@/lib/db/repos/connectionsRepo.js";
import { getDisabledModels } from "@/lib/db/repos/disabledModelsRepo.js";
import { AI_PROVIDERS, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models.js";
import { detectRequiredCapabilities } from "open-sse/services/combo.js";
import { getRoutingMetrics } from "@/lib/db/repos/analyticsRepo.js";
import { getModelAvailability } from "@/lib/db/repos/rateLimitRepo.js";
import { getModelInfo } from "@/sse/services/model.js";

const CHAT_KIND = "llm";
const FREE_PROVIDER_IDS = new Set(Object.keys(FREE_PROVIDERS));
const NOT_TEXT_KEYS = /image|audio|video|file|document|attachment|inline_?data|tool_call|tool_use|function_call|functions/i;
const TEXT_BLOCK_TYPES = new Set(["message", "text", "input_text", "output_text", "text_delta"]);

/** Enumerate supported endpoints only for providers registered in the free category. */
export async function listAutoRoutingCandidates() {
  const [connections, disabled] = await Promise.all([
    getProviderConnections({ isActive: true }),
    getDisabledModels(),
  ]);
  const byProvider = new Map();
  for (const connection of connections) {
    if (!FREE_PROVIDER_IDS.has(connection.provider)) continue;
    if (!byProvider.has(connection.provider)) byProvider.set(connection.provider, []);
    byProvider.get(connection.provider).push(connection);
  }

  const candidates = [];
  for (const provider of FREE_PROVIDER_IDS) {
    const registered = FREE_PROVIDERS[provider];
    if (registered?.hidden) continue;
    const providerConnections = byProvider.get(provider) || [];
    if (!providerConnections.length && !registered?.noAuth) continue;

    const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
    const disabledModels = new Set([...(disabled[provider] || []), ...(disabled[alias] || [])]);
    const models = new Map((PROVIDER_MODELS[alias] || []).filter((model) =>
      (getModelKind(model) || CHAT_KIND) === CHAT_KIND && !model.premier &&
      !(Number(model.theosPerRequest) > 0) && model.isFree !== false && !disabledModels.has(model.id)
    ).map((model) => [model.id, model.name || model.id]));
    // Only registry catalog entries on an explicitly free provider lane are
    // known free. Arbitrary enabledModels and price estimates are not proof.
    for (const [model, name] of models) {
      candidates.push({
        id: `${provider}/${model}`,
        provider,
        providerName: AI_PROVIDERS[provider]?.name || AI_PROVIDERS[provider]?.label || provider,
        model,
        name,
      });
    }
  }
  return candidates.sort((a, b) => a.providerName.localeCompare(b.providerName) || a.model.localeCompare(b.model) || a.id.localeCompare(b.id));
}

/** Auto requests may substitute any eligible model, so support text only. */
export function isTextOnlyAutoRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (detectRequiredCapabilities(body).size > 0) return false;
  if (body.tools?.length || body.tool_choice !== undefined || body.functions !== undefined || body.function_call !== undefined) return false;
  if (body.modalities !== undefined && (!Array.isArray(body.modalities) || body.modalities.some((modality) => modality !== "text"))) return false;
  if (body.response_format && body.response_format.type !== "text") return false;

  const inspect = (value) => {
    if (Array.isArray(value)) return value.every(inspect);
    if (typeof value === "string") return !/data:(?:image\/|audio\/|video\/|application\/pdf)/i.test(value);
    if (!value || typeof value !== "object") return true;
    if (value.role === "tool" || value.role === "function") return false;
    if (typeof value.type === "string" && !TEXT_BLOCK_TYPES.has(value.type)) return false;
    for (const [key, child] of Object.entries(value)) {
      if (/modalities$/i.test(key) && (!Array.isArray(child) || child.some((modality) => String(modality).toLowerCase() !== "text"))) return false;
      if (/response_?mime_?type$/i.test(key) && child !== "text/plain") return false;
      if (NOT_TEXT_KEYS.test(key)) return false;
      if (!inspect(child)) return false;
    }
    return true;
  };

  return inspect(body);
}

/** Keep only currently supported, explicitly approved endpoints. */
export function filterApprovedAutoCandidates(candidates, eligible) {
  if (!eligible || typeof eligible !== "object" || Array.isArray(eligible)) return [];
  return candidates.filter((candidate) => Object.prototype.hasOwnProperty.call(eligible, candidate.id) && Number.isSafeInteger(eligible[candidate.id]) && eligible[candidate.id] >= 0);
}

/** Rank eligible endpoints; detailed mode also reports excluded endpoints. Lower scores win. */
export async function resolveAutoRoutingOrder({ models, strategy = "balanced", budgets = {}, detailed = false }) {
  if (!models.length) return detailed ? { order: [], details: [] } : [];
  const metrics = strategy === "priority" && !detailed ? [] : await getRoutingMetrics();
  const metricByTarget = new Map(metrics.map((row) => [`${row.provider}/${row.model}`, row]));
  const ranked = await Promise.all(models.map(async (name, index) => {
    const { provider, model } = await getModelInfo(name);
    const availability = provider && model
      ? await getModelAvailability({ provider, model, budgets })
      : { limited: true, retryAfterMs: Infinity };
    const metric = metricByTarget.get(`${provider}/${model}`);
    return {
      name, index, limited: availability.limited, retryAfterMs: availability.retryAfterMs,
      ttft: Number.isFinite(metric?.avgTtftMs) ? metric.avgTtftMs : null,
      success: Number.isFinite(metric?.successRate) ? metric.successRate : null,
      headroom: Number.isFinite(availability.headroom) ? availability.headroom : null,
    };
  }));

  // Equal observations receive equal ranks. Unknown endpoints receive the
  // midpoint, not an invented measurement or a nondeterministic exploration turn.
  const metricRank = (field, descending = false) => {
    const values = [...new Set(ranked.filter((row) => !row.limited).map((row) => row[field]).filter(Number.isFinite))]
      .sort((a, b) => descending ? b - a : a - b);
    const ranks = new Map(values.map((value, index) => [value, values.length <= 1 ? 0.5 : index / (values.length - 1)]));
    return (row) => ranks.get(row[field]) ?? 0.5;
  };
  const latencyRank = metricRank("ttft");
  const reliabilityRank = metricRank("success", true);
  const quotaRank = metricRank("headroom", true);
  const score = strategy === "priority" ? () => 0
    : strategy === "fastest" ? latencyRank
    : strategy === "reliable" ? reliabilityRank
    : (row) => latencyRank(row) + reliabilityRank(row) + quotaRank(row);
  for (const row of ranked) row.score = score(row);
  ranked.sort((a, b) => Number(a.limited) - Number(b.limited)
    || (a.limited && b.limited ? a.retryAfterMs - b.retryAfterMs : 0)
    || a.score - b.score || a.index - b.index);
  const order = ranked.filter((row) => !row.limited).map((row) => row.name);
  if (!detailed) return order;
  return { order, details: ranked.map((row, index) => ({
    id: row.name, rank: row.limited ? null : index + 1, score: row.score,
    ttftMs: row.ttft, successRate: row.success, headroom: row.headroom,
    limited: row.limited, retryAfterMs: row.retryAfterMs,
  })) };
}
