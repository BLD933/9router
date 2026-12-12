import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings, getProviderNodeById } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { METRIC_STRATEGIES, resolveRoutingOrder } from "@/lib/services/routingOrder.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { filterApprovedAutoCandidates, isTextOnlyAutoRequest, listAutoRoutingCandidates, resolveAutoRoutingOrder } from "@/lib/services/autoRouting.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, enforceKeyAccessResolved, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { createRequestTelemetry, createAttemptObserver } from "@/lib/services/routingTelemetry.js";
import { lookupResponseCache, createCachedResponse, setResponseCacheHeader, storeResponseCache } from "@/lib/services/responseCache.js";
import { isInspectorReplay, withInspectorReplay } from "@/lib/services/inspectorReplayContext.js";

export async function handleChat(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: modelStr, contextMarker } = stripModelContextMarker(body.model);
  if (contextMarker) body.model = modelStr;

  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (!isInspectorReplay() && settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  const keyAccess = await getKeyAccessContext(request);
  const isAutoModel = modelStr === "auto" || modelStr === "auto:fast" || modelStr === "auto:reliable";
  if (!isAutoModel) {
    const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (keyAccessDenied) return keyAccessDenied;
  }

  // Auth and key access are complete before cache lookup. Scope keys to both the
  // endpoint and hashed caller identity; never persist raw credentials.
  const requestTelemetry = createRequestTelemetry();
  const cacheState = await lookupResponseCache({
    body,
    enabled: !isInspectorReplay() && !isAutoModel && settings.responseCacheEnabled === true,
    // An auto cache hit could outlive candidate approval or key permissions.
    header: isInspectorReplay() || isAutoModel ? "false" : request.headers.get("x-9r-cache"),
    endpoint: clientRawRequest?.endpoint || new URL(request.url).pathname,
    apiKey,
    authorization: request.headers.get("authorization"),
  });
  const finishResponse = async (response) => {
    const marked = setResponseCacheHeader(response, cacheState.status === "miss" ? "miss" : cacheState.status);
    if (!isInspectorReplay() && cacheState.status === "miss") {
      const ttlMs = Number(settings.responseCacheTtlSec ?? 300) * 1000;
      const latest = requestTelemetry.attempts.findLast((attempt) => attempt.outcome === "success");
      await storeResponseCache({ key: cacheState.key, response: marked, provider: latest?.provider || "", model: latest?.model || modelStr, ttlMs });
    }
    return marked;
  };
  if (cacheState.cached) {
    requestTelemetry.record({ provider: cacheState.cached.provider || "cache", model: cacheState.cached.model || modelStr, outcome: "cache_hit", kind: "cache", status: cacheState.cached.status || 200, durationMs: 0 });
    return createCachedResponse(cacheState.cached);
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = !isAutoModel && handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return finishResponse(bypassResponse.response || bypassResponse);

  const runtimeContext = { telemetry: requestTelemetry, signal: request.signal, comboPath: [] };
  if (isAutoModel) {
    if (!settings.autoRoutingEnabled) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Auto routing is disabled");
    if (!isTextOnlyAutoRequest(body)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Auto routing supports text-only requests without tools");

    const approved = filterApprovedAutoCandidates(
      await listAutoRoutingCandidates(),
      settings.autoRoutingEligible,
    ).sort((a, b) => settings.autoRoutingEligible[a.id] - settings.autoRoutingEligible[b.id] || a.id.localeCompare(b.id));
    const allowed = [];
    for (const candidate of approved) {
      const info = await getModelInfo(candidate.id);
      if (info?.provider && !await enforceKeyAccessResolved(keyAccess, modelStr, info.provider, info.model)) allowed.push(candidate);
    }
    if (!allowed.length) return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, "No eligible free auto-routing endpoints are available for this request. Approve active free endpoints and check API-key model access.");
    runtimeContext.comboPath = [modelStr];
    runtimeContext.autoRouting = true;

    const forcedStrategy = modelStr === "auto:fast" ? "fastest" : modelStr === "auto:reliable" ? "reliable" : settings.autoRoutingStrategy || "balanced";
    const candidates = await resolveAutoRoutingOrder({
      models: allowed.map((candidate) => candidate.id),
      strategy: forcedStrategy,
      budgets: settings.rateLimitBudgets || {},
    });
    if (!candidates.length) return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, "No eligible free auto-routing endpoints currently have available quota");
    log.info("CHAT", `Auto routing (${forcedStrategy}): ${candidates.join(", ")}`);
    let response;
    for (const candidate of candidates) {
      if (runtimeContext.signal?.aborted) return errorResponse(499, "Request aborted");
      response = await handleSingleModelChat(body, candidate, clientRawRequest, request, apiKey, null, runtimeContext);
      // Return successful streams untouched; never switch after handing bytes to the client.
      if (response.status !== 429 && response.status !== 408 && response.status < 500) return finishResponse(response);
      if (candidate !== candidates[candidates.length - 1]) await response.body?.cancel();
    }
    return finishResponse(response);
  }

  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) runtimeContext.comboPath = [modelStr];
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings), comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return finishResponse(await handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m, isPanel, panelSignal) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, null, panelSignal ? { ...runtimeContext, signal: panelSignal } : runtimeContext);
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
        signal: runtimeContext.signal,
      }));
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return finishResponse(await handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, null, runtimeContext),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      signal: runtimeContext.signal,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({ body: b, models: m, routerModel: comboCfg.routerModel, log })
        : null,
      resolveRoutingOrder: METRIC_STRATEGIES.has(comboStrategy)
        ? (models) => resolveRoutingOrder({ models, strategy: comboStrategy, budgets: settings.rateLimitBudgets || {} })
        : null,
    }));
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return finishResponse(await handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, null, runtimeContext),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      signal: runtimeContext.signal,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    }));
  }

  return finishResponse(await handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null, runtimeContext));
}

function replayErrorCategory(status) {
  if (status === 499 || status === 408) return "timeout";
  if (status === 401 || status === 403) return "authorization";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "upstream_error";
  return "invalid_request";
}

function replayErrorResponse(status = 502) {
  const safeStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
  return new Response(JSON.stringify({ error: { message: replayErrorCategory(safeStatus), type: "inspector_replay_error" } }), {
    status: safeStatus,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

/**
 * Authenticated dashboard replay entry point. The route performs strict JWT
 * validation; this wrapper supplies an internal privacy scope rather than a
 * caller-controlled header/body marker and then delegates to normal routing.
 */
export async function handleInspectorReplay(request) {
  try {
    const source = await request.json();
    const body = source && typeof source === "object" ? { ...source } : {};
    // Keep function definitions/history intact; the inspector validator rejects
    // hosted tools, and unsafe autonomous executors are blocked after resolution.
    body.stream = false;
    const sourceUrl = new URL(request.url);
    const replayRequest = new Request(new URL(sourceUrl.pathname, "http://localhost"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-9r-cache": "false",
      },
      body: JSON.stringify(body),
      signal: request.signal,
    });
    return await withInspectorReplay(async () => {
      const response = await handleChat(replayRequest);
      // Drain inside the trusted scope as well: delayed response callbacks must
      // not create captures after the routing handler has already returned.
      const responseBody = await response.text();
      if (!response.ok) return replayErrorResponse(response.status);
      return new Response(responseBody, { status: response.status, headers: response.headers });
    });
  } catch {
    return replayErrorResponse(502);
  }
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, requestedModel = null, runtimeContext = null) {
  runtimeContext ||= { telemetry: createRequestTelemetry(), signal: request?.signal, comboPath: [] };
  if (runtimeContext.signal?.aborted) return errorResponse(499, "Request aborted");
  if (runtimeContext.comboPath?.includes(modelStr)) return errorResponse(400, "Recursive combo configuration");
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      runtimeContext = { ...runtimeContext, comboPath: [...(runtimeContext.comboPath || []), modelStr] };
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel, panelSignal) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, null, panelSignal ? { ...runtimeContext, signal: panelSignal } : runtimeContext);
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
          signal: runtimeContext.signal,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, null, runtimeContext),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        sessionId: nestedSessionId,
        signal: runtimeContext.signal,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
        resolveRoutingOrder: METRIC_STRATEGIES.has(comboStrategy)
          ? (models) => resolveRoutingOrder({ models, strategy: comboStrategy, budgets: chatSettings.rateLimitBudgets || {} })
          : null,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;
  if (isInspectorReplay() && (provider === "devin-cli" || provider === "cursor")) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Agent executors are not supported for replay");
  }
  const providerNode = await getProviderNodeById(provider);

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  while (true) {
    if (runtimeContext.signal?.aborted) return errorResponse(499, "Request aborted");
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { requestedModel: requestedModel || model, preferredConnectionId: runtimeContext.connectionId });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }
    const selectedId = credentials.connectionId || credentials.id || "";
    if (runtimeContext.connectionId && selectedId !== runtimeContext.connectionId) {
      return errorResponse(503, "Requested connection is unavailable for this model");
    }
    if (excludeConnectionIds.has(selectedId)) return errorResponse(lastStatus || 429, lastError || "All accounts unavailable", lastHeaders);
    // Legacy connections may predate node-level quirks. Copy ONLY quirk fields;
    // connection proxy/OAuth metadata must not be overwritten by node data.
    if (providerNode) {
      const nodeQuirks = providerNode.providerSpecificData || {};
      const quirks = Object.fromEntries(["authHeader", "customHeaders", "bodyOverrides"].filter((key) => nodeQuirks[key] !== undefined || providerNode[key] !== undefined).map((key) => [key, nodeQuirks[key] ?? providerNode[key]]));
      credentials.providerSpecificData = { ...(credentials.providerSpecificData || {}), ...quirks };
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    const chatSettings = await getSettings();
    const typeOverrides = (chatSettings.providerOverrides || {})[providerNode?.type] || {};
    const idOverrides = (chatSettings.providerOverrides || {})[provider] || {};
    const providerOverrides = {
      ...typeOverrides, ...idOverrides,
      headers: { ...(typeOverrides.headers || {}), ...(idOverrides.headers || {}) },
      customHeaders: { ...(typeOverrides.customHeaders || {}), ...(idOverrides.customHeaders || {}) },
      bodyOverrides: {
        ...(typeOverrides.bodyOverrides || {}), ...(idOverrides.bodyOverrides || {}),
        inject: { ...(typeOverrides.bodyOverrides?.inject || {}), ...(idOverrides.bodyOverrides?.inject || {}) },
      },
    };
    const attemptObserver = createAttemptObserver({
      telemetry: runtimeContext.telemetry, provider, model,
      connectionId: credentials.connectionId || credentials.id || "",
      budgets: chatSettings.rateLimitBudgets || {}, body,
      signal: runtimeContext.signal,
    });

    // Use shared chatCore
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: chatSettings.customPrompt || "",
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: isInspectorReplay() ? null : appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      },
      onAttempt: attemptObserver,
      signal: runtimeContext.signal,
    });
    if (runtimeContext.connectionId) return result.response;
    if (result.rateLimitDenied) {
      const selectedId = credentials.connectionId || credentials.id || "";
      if (excludeConnectionIds.has(selectedId)) return result.response;
      excludeConnectionIds.add(selectedId);
      lastError = result.error;
      lastStatus = 429;
      lastHeaders = result.response?.headers;
      continue;
    }
    if (result.success) return result.response;
    if (runtimeContext.autoRouting && result.status !== 429 && result.status !== 408 && result.status !== undefined && !(result.status >= 500)) return result.response;

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}

/** Internal credential-routed entry point; never exposed as an unauthenticated HTTP path. */
export async function dispatchProviderChat({ provider, model, body, connectionId, signal, telemetry }) {
  return handleSingleModelChat(body, `${provider}/${model}`, { endpoint: "/internal/provider-probe", body, headers: {} }, null, null, null, {
    telemetry: telemetry || createRequestTelemetry({ kind: "probe" }), connectionId, signal, comboPath: [],
  });
}
