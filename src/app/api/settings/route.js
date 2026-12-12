import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { resetComboRotation } from "open-sse/services/combo.js";
import bcrypt from "bcryptjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SETTINGS_RESPONSE_HEADERS = {
  "Cache-Control": "no-store"
};

// Secrets must never be mass-assigned from request body (CWE-915)
const PROTECTED_SETTING_KEYS = ["password", "mitmSudoEncrypted"];

export async function GET(request) {
  try {
    const settings = await getSettings();
    const { password, oidcClientSecret, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    
    const enableRequestLogs = process.env.ENABLE_REQUEST_LOGS === "true";
    const enableTranslator = process.env.ENABLE_TRANSLATOR === "true";
    if (request?.url && new URL(request.url).searchParams.get("autoRoutingCandidates") === "1") {
      const { listAutoRoutingCandidates, filterApprovedAutoCandidates, resolveAutoRoutingOrder } = await import("@/lib/services/autoRouting.js");
      const candidates = await listAutoRoutingCandidates();
      const eligible = settings.autoRoutingEligible || {};
      const models = filterApprovedAutoCandidates(candidates, eligible)
        .map(({ id }) => id)
        .sort((a, b) => eligible[a] - eligible[b] || a.localeCompare(b));
      safeSettings.autoRoutingCandidates = candidates;
      safeSettings.autoRoutingRanking = await resolveAutoRoutingOrder({
        models,
        strategy: settings.autoRoutingStrategy || "balanced",
        budgets: settings.rateLimitBudgets || {},
        detailed: true,
      });
      safeSettings.autoRoutingRankedAt = new Date().toISOString();
    }
    
    return NextResponse.json({ 
      ...safeSettings, 
      enableRequestLogs,
      enableTranslator,
      hasPassword: !!password
    }, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error getting settings:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PATCH(request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Settings must be an object" }, { status: 400 });
    }
    for (const key of ["responseCacheEnabled", "healthProbeSkipPaid"]) {
      if (Object.prototype.hasOwnProperty.call(body, key) && typeof body[key] !== "boolean") {
        return NextResponse.json({ error: `${key} must be a boolean` }, { status: 400 });
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "autoRoutingEnabled") && typeof body.autoRoutingEnabled !== "boolean") {
      return NextResponse.json({ error: "autoRoutingEnabled must be a boolean" }, { status: 400 });
    }
    if (Object.prototype.hasOwnProperty.call(body, "autoRoutingStrategy") &&
        !["balanced", "fastest", "reliable", "priority"].includes(body.autoRoutingStrategy)) {
      return NextResponse.json({ error: "autoRoutingStrategy must be balanced, fastest, reliable, or priority" }, { status: 400 });
    }
    if (Object.prototype.hasOwnProperty.call(body, "autoRoutingEligible")) {
      const eligible = body.autoRoutingEligible;
      const entries = eligible && typeof eligible === "object" && !Array.isArray(eligible) ? Object.entries(eligible) : null;
      const priorities = entries?.map(([, priority]) => priority);
      const invalid = !entries || entries.length > 1000 || entries.some(([id, priority]) =>
        id.length > 512 || !/^[A-Za-z0-9][A-Za-z0-9._-]*\/[^\s]+$/.test(id) ||
        id.endsWith("/") || id.includes("//") || ["__proto__", "prototype", "constructor"].includes(id.split("/")[0]) ||
        !Number.isSafeInteger(priority) || priority < 0 || priority > 10000
      ) || new Set(priorities).size !== priorities.length;
      if (invalid) return NextResponse.json({ error: "autoRoutingEligible must map provider/model IDs to unique integer priorities from 0 to 10000 (maximum 1000 endpoints)" }, { status: 400 });
    }
    if (Object.prototype.hasOwnProperty.call(body, "responseCacheTtlSec") &&
        (!Number.isSafeInteger(body.responseCacheTtlSec) || body.responseCacheTtlSec < 1 || body.responseCacheTtlSec > 86400)) {
      return NextResponse.json({ error: "responseCacheTtlSec must be an integer from 1 to 86400" }, { status: 400 });
    }
    if (Object.prototype.hasOwnProperty.call(body, "rateLimitBudgets")) {
      const budgets = body.rateLimitBudgets;
      const invalid = !budgets || typeof budgets !== "object" || Array.isArray(budgets) ||
        Object.keys(budgets).length > 256 || Object.entries(budgets).some(([scope, limits]) =>
          !scope.trim() || scope.length > 256 || ["__proto__", "prototype", "constructor"].includes(scope) ||
          !limits || typeof limits !== "object" || Array.isArray(limits) ||
          Object.entries(limits).some(([key, value]) => !["rpm", "rpd", "tpm"].includes(key) || !Number.isSafeInteger(value) || value < 0)
        );
      if (invalid) return NextResponse.json({ error: "rateLimitBudgets must map provider or provider/model to nonnegative integer rpm/rpd/tpm limits (maximum 256 scopes)" }, { status: 400 });
    }

    // Strip protected secrets before any internal handling sets them
    for (const key of PROTECTED_SETTING_KEYS) delete body[key];

    // If updating password, hash it
    if (body.newPassword) {
      const settings = await getSettings();
      const currentHash = settings.password;

      // Verify current password if it exists
      if (currentHash) {
        if (!body.currentPassword) {
          return NextResponse.json({ error: "Current password required" }, { status: 400 });
        }
        const isValid = await bcrypt.compare(body.currentPassword, currentHash);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      } else {
        // First time setting password, no current password needed
        // Allow empty currentPassword or default "123456"
        if (body.currentPassword && body.currentPassword !== "123456") {
           return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      }

      const salt = await bcrypt.genSalt(10);
      body.password = await bcrypt.hash(body.newPassword, salt);
      delete body.newPassword;
      delete body.currentPassword;
    }

    if (Object.prototype.hasOwnProperty.call(body, "oidcClientSecret")) {
      if (!body.oidcClientSecret || !String(body.oidcClientSecret).trim()) {
        delete body.oidcClientSecret;
      }
    }

    const settings = await updateSettings(body);

    // Apply outbound proxy settings immediately (no restart required)
    if (
      Object.prototype.hasOwnProperty.call(body, "outboundProxyEnabled") ||
      Object.prototype.hasOwnProperty.call(body, "outboundProxyUrl") ||
      Object.prototype.hasOwnProperty.call(body, "outboundNoProxy")
    ) {
      applyOutboundProxyEnv(settings);
    }

    // Invalidate combo rotation state when strategy settings change
    if (
      Object.prototype.hasOwnProperty.call(body, "comboStrategy") ||
      Object.prototype.hasOwnProperty.call(body, "comboStickyRoundRobinLimit") ||
      Object.prototype.hasOwnProperty.call(body, "comboStrategies")
    ) {
      resetComboRotation();
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "claudeAutoPing") ||
      Object.prototype.hasOwnProperty.call(body, "codexAutoPing")
    ) {
      // Keep the scheduler absent when no account opted in; load its provider graph only on demand.
      import("@/shared/services/quotaAutoPing")
        .then(({ configureQuotaAutoPing }) => {
          configureQuotaAutoPing(settings);
        })
        .catch((error) => console.warn("[AutoPing] settings update failed:", error.message));
    }

    const { password, oidcClientSecret, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    return NextResponse.json(safeSettings, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error updating settings:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
