import { getRoutingMetrics } from "@/lib/db/repos/analyticsRepo.js";
import { getModelAvailability } from "@/lib/db/repos/rateLimitRepo.js";
import { getModelInfo } from "@/sse/services/model.js";

export const METRIC_STRATEGIES = new Set(["fastest-ttft", "lowest-latency", "highest-success-rate", "rate-limit-aware"]);
const explorationTurns = new Map();

/** Server-side ordering callback; the shared combo engine stays database-free. */
export async function resolveRoutingOrder({ models, strategy, budgets = {} }) {
  const metrics = strategy === "rate-limit-aware" ? [] : await getRoutingMetrics();
  const rows = new Map(metrics.map((row) => [`${row.provider}/${row.model}`, row]));
  const ranked = await Promise.all(models.map(async (name, index) => {
    // Resolve aliases and dynamic compatible nodes exactly as normal chat does.
    const { provider, model } = await getModelInfo(name);
    if (!provider) return { name, index, value: null, limited: false };
    if (strategy === "rate-limit-aware") {
      const availability = await getModelAvailability({ provider, model, budgets });
      return { name, index, value: availability.retryAfterMs || 0, limited: availability.limited };
    }
    const row = rows.get(`${provider}/${model}`);
    const value = strategy === "fastest-ttft" ? row?.avgTtftMs
      : strategy === "lowest-latency" ? row?.avgLatencyMs : row?.successRate;
    return { name, index, value: Number.isFinite(value) ? value : null, ttft: row?.avgTtftMs ?? Infinity, limited: false };
  }));
  if (strategy === "rate-limit-aware") {
    // A cooled account is not a cooled model: availability considers every active
    // account. When all are limited, try the earliest recoverable member first.
    return ranked.sort((a, b) => Number(a.limited) - Number(b.limited) || a.value - b.value || a.index - b.index).map((row) => row.name);
  }
  const known = ranked.filter((row) => row.value !== null).map((row) => row.value).sort((a, b) => a - b);
  const neutral = known.length ? known[Math.floor(known.length / 2)] : 0;
  const unknown = ranked.filter((row) => row.value === null);
  const key = `${strategy}:${models.join("\0")}`;
  const turn = explorationTurns.get(key) || 0;
  // Bound in-memory state when users edit/create many combos.
  if (!explorationTurns.has(key) && explorationTurns.size >= 256) explorationTurns.delete(explorationTurns.keys().next().value);
  explorationTurns.set(key, turn + 1);
  const explore = unknown.length && turn % 5 === 0 ? unknown[Math.floor(turn / 5) % unknown.length].name : null;
  const direction = strategy === "highest-success-rate" ? -1 : 1;
  return ranked.sort((a, b) => Number(b.name === explore) - Number(a.name === explore)
    || direction * ((a.value ?? neutral) - (b.value ?? neutral))
    || (strategy === "highest-success-rate" ? a.ttft - b.ttft : 0)
    || a.index - b.index).map((row) => row.name);
}
