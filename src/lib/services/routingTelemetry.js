import { isInspectorReplay } from "./inspectorReplayContext.js";
import { randomUUID } from "node:crypto";
import { recordAttempt } from "@/lib/db/repos/analyticsRepo.js";
import { reserveRateLimit, recordTokenUsage, setCooldown } from "@/lib/db/repos/rateLimitRepo.js";
import { canonicalizeUsage } from "open-sse/utils/usageTracking.js";

/** Normalize every provider usage shape into the analytics schema. */
export function normalizeTelemetryUsage(usage) {
  const source = usage && typeof usage === "object" ? usage : {};
  const canonical = canonicalizeUsage(source);
  const promptTokens = Number(canonical?.prompt_tokens ?? source.promptTokens ?? source.prompt_tokens ?? source.input_tokens ?? 0);
  const completionTokens = Number(canonical?.completion_tokens ?? source.completionTokens ?? source.completion_tokens ?? source.output_tokens ?? 0);
  return {
    promptTokens: Number.isFinite(promptTokens) ? Math.max(0, Math.trunc(promptTokens)) : 0,
    completionTokens: Number.isFinite(completionTokens) ? Math.max(0, Math.trunc(completionTokens)) : 0,
  };
}

function persist(event) {
  // Telemetry must never be on the request's critical path. Keep the catch here,
  // rather than at each caller, so a partially migrated database cannot break chat.
  Promise.resolve().then(() => recordAttempt(event)).catch(() => {});
}

/**
 * Request-scoped telemetry state. A single instance is passed through nested
 * combos and account fallback, making ordinal allocation deterministic even when
 * a fusion caller starts several leaves in parallel.
 */
export function createRequestTelemetry({ requestId = randomUUID(), kind = "chat", onRecord = null } = {}) {
  const replay = isInspectorReplay();
  let nextOrdinal = 0;
  const attempts = new Set();
  return {
    requestId,
    start({ provider = "unknown", model = "unknown", connectionId = "", startedAt = Date.now() } = {}) {
      const ordinal = ++nextOrdinal;
      let finished = false;
      const finish = ({
        outcome = "error", status = 200, ttftMs = null, durationMs = Date.now() - startedAt,
        promptTokens = 0, completionTokens = 0, errorSummary = null, timestamp, kind: eventKind = kind,
      } = {}) => {
        if (finished) return null;
        finished = true;
        const normalized = normalizeTelemetryUsage({ prompt_tokens: promptTokens, completion_tokens: completionTokens });
        const event = {
          requestId, ordinal, provider, model, connectionId: connectionId || "", outcome, status,
          ttftMs: Number.isFinite(ttftMs) && ttftMs >= 0 ? Math.trunc(ttftMs) : null,
          durationMs: Number.isFinite(durationMs) && durationMs >= 0 ? Math.trunc(durationMs) : Math.max(0, Date.now() - startedAt),
          ...normalized, errorSummary: errorSummary == null ? null : replay ? `HTTP ${status}` : String(errorSummary), kind: eventKind,
          timestamp: timestamp || new Date(startedAt).toISOString(),
        };
        attempts.add(event);
        persist(event);
        try { onRecord?.(event); } catch { /* observers are advisory */ }
        return event;
      };
      return { ordinal, startedAt, finish };
    },
    record({ provider = "unknown", model = "unknown", connectionId = "", ...details } = {}) {
      const startedAt = details.startedAt || Date.now();
      const attempt = this.start({ provider, model, connectionId, startedAt });
      return attempt.finish(details);
    },
    get attempts() { return [...attempts]; },
  };
}

/** Server-only reservation factory injected into the shared chat core. */
export function createAttemptObserver({ telemetry, provider, model, connectionId = "", budgets = {}, body, signal }) {
  return async ({ body: upstreamBody = body } = {}) => {
    const estimated = Math.max(1, Math.ceil(JSON.stringify(upstreamBody || {}).length / 4));
    const scope = { provider, model, connectionId };
    // Budget failures are not telemetry failures: fail closed rather than sending
    // unaccounted upstream work while the configured limits cannot be checked.
    const reservation = await reserveRateLimit({ ...scope, budgets, promptTokens: estimated });
    const attempt = telemetry.start(scope);
    if (!reservation.allowed) {
      attempt.finish({ outcome: "error", status: 429, durationMs: 0, errorSummary: `Rate limit (${reservation.reason || "budget"})` });
      return { allowed: false, retryAfterMs: reservation.retryAfterMs || 1000, reason: reservation.reason };
    }
    let tokens = null;
    let ttftMs = null;
    let status = 200;
    let contentSeen = false;
    let responseError = null;
    let finished = false;
    return {
      allowed: true,
      firstByte() { if (ttftMs === null) ttftMs = Date.now() - attempt.startedAt; },
      usage(usage, hasContent = null, error = null) {
        if (usage) tokens = normalizeTelemetryUsage(usage);
        if (hasContent !== null) contentSeen = !!hasContent;
        if (error) responseError = typeof error === "string" ? error : error.message || "Upstream stream failed";
      },
      async headers(response) {
        status = response.status;
        if (status !== 429) return;
        const now = Date.now();
        const retryAfter = response.headers.get("retry-after");
        const seconds = retryAfter === null ? NaN : Number(retryAfter);
        const parsedDate = retryAfter ? Date.parse(retryAfter) : NaN;
        const expiresAtMs = Number.isFinite(seconds) ? now + Math.max(0, seconds) * 1000
          : Number.isFinite(parsedDate) ? parsedDate : now + 60000;
        await setCooldown({ ...scope, expiresAtMs, source: retryAfter ? "retry-after" : "heuristic" }).catch(() => {});
      },
      finish({ outcome, status: finalStatus = status, errorSummary = null } = {}) {
        if (finished) return;
        if (outcome === "cancelled" && signal?.reason?.name === "TimeoutError") {
          outcome = "error";
          finalStatus = 504;
          errorSummary = "Probe timed out";
        }
        finished = true;
        if (tokens) {
          const delta = tokens.promptTokens + tokens.completionTokens - estimated;
          Promise.resolve().then(() => recordTokenUsage({ ...scope, tokens: delta })).catch(() => {});
        }
        return attempt.finish({
          outcome: outcome || (responseError ? "error" : contentSeen === false ? "empty" : "success"),
          status: responseError && finalStatus < 400 ? 502 : finalStatus, ttftMs, ...tokens, errorSummary: errorSummary || responseError,
        });
      },
    };
  };
}
