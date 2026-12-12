import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { getDashboardAuthSession } from "@/lib/auth/dashboardSession.js";
import { getSettings, getProviderConnections, getProviderNodes, getCustomModels, getModelAliases } from "@/lib/localDb.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { getRequestDetailById } from "@/lib/db/repos/requestDetailsRepo.js";
import { getAdapter } from "@/lib/db/driver.js";
import { AI_PROVIDERS, getProviderAlias } from "@/shared/constants/providers.js";
import { buildModelGroups } from "@/shared/utils/selectableModels.js";
import { filterApprovedAutoCandidates, isTextOnlyAutoRequest, listAutoRoutingCandidates } from "@/lib/services/autoRouting.js";
import { getModelInfo } from "@/sse/services/model.js";
import { INSPECTOR_MAX_BYTES, INSPECTOR_SECTIONS, inspectorChangedSections, inspectorStableString, redactInspectorValue, validateInspectorDraft } from "./requestInspector.js";

const SCOPE = "request-inspector";
const SUBMISSIONS = "request-inspector-submissions";
const LEASES = "request-inspector-leases";
const REVEAL_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 120000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENDPOINTS = { "/v1/chat/completions": "openai", "/v1/responses": "openai-responses", "/v1/messages": "claude" };
const hash = (value) => createHash("sha256").update(value).digest("hex");
const parse = (value) => { try { return JSON.parse(value); } catch { return null; } };
class InspectorError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}
function fail(status, message, extra) { throw new InspectorError(status, message, extra); }
function json(value, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store, private", "Pragma": "no-cache", "X-Content-Type-Options": "nosniff", "Vary": "Cookie, Origin" } });
}
function cookieToken(request) {
  const fromNext = request.cookies?.get?.("auth_token")?.value;
  if (fromNext) return fromNext;
  const cookie = request.headers.get("cookie") || "";
  const match = cookie.match(/(?:^|;\s*)auth_token=([^;]*)/);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
}
async function authorize(request) {
  const origin = request.headers.get("origin");
  const requestUrl = new URL(request.url);
  // NextURL normalizes loopback IPs to localhost; Host preserves the browser origin.
  const host = request.headers.get("host");
  if (host) requestUrl.host = host;
  if (!origin || origin !== requestUrl.origin || request.headers.get("sec-fetch-site") === "cross-site") fail(403, "A same-origin dashboard request is required.");
  const settings = await getSettings();
  if (settings?.requireLogin === false) fail(403, "Enable dashboard login to inspect or replay requests.");
  const token = cookieToken(request);
  const session = await getDashboardAuthSession(token);
  if (!session || session.authenticated !== true || !Number.isFinite(session.exp) || session.exp * 1000 <= Date.now()) fail(401, "A valid dashboard session is required.");
  return { settings, sessionHash: hash(token), actorHash: hash(String(session.sub || session.oidcSub || session.samlNameId || "dashboard")), sessionExpires: session.exp * 1000 };
}
async function signingKey(db) {
  db.run("INSERT OR IGNORE INTO kv(scope, key, value) VALUES(?, ?, ?)", [SCOPE, "signing-key", randomBytes(32).toString("hex")]);
  const secret = db.get("SELECT value FROM kv WHERE scope = ? AND key = ?", [SCOPE, "signing-key"])?.value;
  if (typeof secret !== "string" || !/^[0-9a-f]{64}$/.test(secret)) fail(503, "Inspector authorization is unavailable.");
  return secret;
}
function sourceDigest(detail) { return hash(inspectorStableString(detail.request) || "null"); }
async function createReveal(db, context, source) {
  const encoded = Buffer.from(JSON.stringify({ v: 1, session: context.sessionHash, source: hash(source.id), digest: source.digest, exp: Math.min(Date.now() + REVEAL_MS, context.sessionExpires) })).toString("base64url");
  return `${encoded}.${createHmac("sha256", await signingKey(db)).update(encoded).digest("base64url")}`;
}
async function verifyReveal(db, token, context, source) {
  if (typeof token !== "string" || token.length > 2048) fail(403, "Reveal this request again before sending.");
  const parts = token.split(".");
  if (parts.length !== 2) fail(403, "Reveal this request again before sending.");
  const signature = createHmac("sha256", await signingKey(db)).update(parts[0]).digest();
  const provided = Buffer.from(parts[1], "base64url");
  if (provided.length !== signature.length || !timingSafeEqual(provided, signature)) fail(403, "Reveal authorization is invalid.");
  const payload = parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  if (!payload || payload.v !== 1 || payload.session !== context.sessionHash || payload.source !== hash(source.id) || payload.digest !== source.digest || !Number.isFinite(payload.exp) || payload.exp <= Date.now()) fail(403, "Reveal authorization expired or does not match this session and source.");
}
function incomplete(value, depth = 0) {
  if (depth > 48) return true;
  if (!value || typeof value !== "object") return false;
  if (value._truncated === true || value.truncated === true || value.redacted === true || value._originalSize !== undefined || value._preview !== undefined) return true;
  return Object.values(value).some((child) => incomplete(child, depth + 1));
}
function hasMedia(value) {
  if (Array.isArray(value)) return value.some(hasMedia);
  if (typeof value === "string") return /data:(?:image|audio|video|application\/(?:pdf|octet-stream))/i.test(value);
  if (!value || typeof value !== "object") return false;
  if (typeof value.type === "string" && /^(?:input_)?(?:image|audio|video|file|document)|^computer|^web_search|^code_interpreter/i.test(value.type)) return true;
  return Object.entries(value).some(([key, child]) => /^(?:image_url|input_audio|audio|file_data|file_id|attachments|document|inline_data)$/i.test(key) || hasMedia(child));
}
async function readSource(id) {
  if (typeof id !== "string" || !id || id.length > 512 || /[\x00-\x1f]/.test(id)) fail(400, "Invalid request detail id.");
  const detail = await getRequestDetailById(id);
  if (!detail) fail(404, "Request detail was not found or has expired.");
  const request = detail.request;
  const endpoint = typeof request?.endpoint === "string" ? request.endpoint.replace(/^\/api(?=\/v1\/)/, "") : null;
  const format = ENDPOINTS[endpoint] || null;
  const body = request?.body;
  const reasons = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) reasons.push("The complete original request body was not recorded.");
  if (!format) reasons.push("The original endpoint is missing or is not supported for replay.");
  if (incomplete(request)) reasons.push("The captured original request is truncated or incomplete.");
  if (hasMedia(body)) reasons.push("Media, file, and built-in executable tool requests are read-only.");
  if (body && JSON.stringify(body).length > INSPECTOR_MAX_BYTES) reasons.push("The original request exceeds the inspector size limit.");
  const safeDetail = redactInspectorValue(detail);
  const draft = body && typeof body === "object" && !Array.isArray(body) && !incomplete(request)
    ? { ...safeDetail.request.body, stream: false } : null;
  return { id, detail: safeDetail, endpoint, format, draft, replayable: reasons.length === 0, reasons, digest: sourceDigest(detail) };
}

async function configuredTargets(settings, body) {
  // This is the local picker catalog, not /v1/models (which performs live I/O).
  const [allConnections, providerNodes, customModels, modelAliases, disabledModels] = await Promise.all([
    getProviderConnections(), getProviderNodes(), getCustomModels(), getModelAliases(), getDisabledModels(),
  ]);
  const connections = allConnections.filter((connection) => connection.isActive === true);
  const groups = buildModelGroups({ connections, allConnections, providerNodes, customModels, modelAliases, disabledModels });
  const targets = new Map();
  for (const [provider, group] of Object.entries(groups)) {
    if (["devin-cli", "cursor"].includes(provider) || AI_PROVIDERS[provider]?.hidden) continue; // Autonomous agent executors are not passive tool definitions.
    const rows = allConnections.filter((connection) => connection.provider === provider);
    if (!connections.some((connection) => connection.provider === provider) && !(AI_PROVIDERS[provider]?.noAuth === true && rows.length === 0)) continue;
    for (const model of group.models || []) {
      if (model.isPlaceholder || (model.kind && model.kind !== "llm") || typeof model.value !== "string") continue;
      targets.set(model.value, { id: model.value, label: String(`${group.name} / ${model.name || model.id}`) });
      // Both registered provider id and its display/transport alias are valid routing names.
      const canonical = `${provider}/${model.id}`;
      targets.set(canonical, { id: canonical, label: String(`${group.name} / ${model.name || model.id}`) });
      const alias = `${getProviderAlias(provider)}/${model.id}`;
      if (alias === model.value) targets.set(alias, { id: alias, label: String(`${group.name} / ${model.name || model.id}`) });
    }
  }
  for (const [alias, target] of Object.entries(modelAliases || {})) if (targets.has(target) && typeof alias === "string" && !targets.has(alias)) targets.set(alias, { id: alias, label: `${alias} (${targets.get(target).label})` });
  if (settings.autoRoutingEnabled && isTextOnlyAutoRequest(body)) {
    const approved = filterApprovedAutoCandidates(await listAutoRoutingCandidates(), settings.autoRoutingEligible)
      .filter((candidate) => !["devin-cli", "cursor"].includes(candidate.provider) && targets.has(candidate.id));
    if (approved.length) for (const id of ["auto", "auto:fast", "auto:reliable"]) targets.set(id, { id, label: `Approved free auto routing (${id === "auto" ? "default" : id.slice(5)})` });
  }
  return [...targets.values()].map((target) => redactInspectorValue(target));
}
async function boundedJson(stream, maxBytes, signal) {
  if (!stream) fail(400, "A JSON body is required.");
  const reader = stream.getReader();
  const chunks = [];
  let length = 0;
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      if (signal?.aborted) fail(499, "Request was cancelled.");
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) { await reader.cancel(); fail(413, "JSON exceeds the inspector size limit."); }
      chunks.push(Buffer.from(value));
    }
    if (signal?.aborted) fail(499, "Request was cancelled.");
    try { return JSON.parse(Buffer.concat(chunks, length).toString("utf8")); } catch { fail(400, "A valid JSON body is required."); }
  } finally { signal?.removeEventListener("abort", cancel); reader.releaseLock(); }
}
function getMeta(db, key) { return parse(db.get("SELECT value FROM kv WHERE scope = ? AND key = ?", [SUBMISSIONS, key])?.value); }
function put(db, scope, key, value) {
  db.run("INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value", [scope, key, JSON.stringify(value)]);
}
function claim(db, context, source, submissionId, model, changedSections) {
  const key = hash(`${context.sessionHash}:${submissionId}`);
  const replayId = randomUUID();
  const createdAtMs = Date.now();
  db.transaction(() => {
    // First write takes the SQLite write lock before reading dedup/lease state.
    db.run("DELETE FROM kv WHERE scope = ? AND CAST(json_extract(value, '$.createdAtMs') AS INTEGER) < ?", [SUBMISSIONS, createdAtMs - RETENTION_MS]);
    const existing = getMeta(db, key);
    if (existing) fail(409, "This submission was already received. It will not be replayed again.", { replayId: existing.replayId, status: existing.status });
    const lease = parse(db.get("SELECT value FROM kv WHERE scope = ? AND key = ?", [LEASES, context.sessionHash])?.value);
    if (lease?.expiresAtMs > createdAtMs) fail(409, "Another replay is active for this session.");
    put(db, LEASES, context.sessionHash, { replayId, expiresAtMs: createdAtMs + TIMEOUT_MS + 60000 });
    put(db, SUBMISSIONS, key, { replayId, actorHash: context.actorHash, sessionHash: context.sessionHash, sourceId: redactInspectorValue(source.id), model, createdAtMs, status: "pending", changedSections, tokens: {} });
  });
  return { key, replayId };
}
function complete(db, context, claimInfo, status, tokens = {}) {
  db.transaction(() => {
    const meta = getMeta(db, claimInfo.key);
    if (meta) put(db, SUBMISSIONS, claimInfo.key, { ...meta, status, tokens, completedAtMs: Date.now() });
    const lease = parse(db.get("SELECT value FROM kv WHERE scope = ? AND key = ?", [LEASES, context.sessionHash])?.value);
    if (lease?.replayId === claimInfo.replayId) db.run("DELETE FROM kv WHERE scope = ? AND key = ?", [LEASES, context.sessionHash]);
  });
}
function usageNumbers(body) {
  const usage = body?.usage || {};
  const result = {};
  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) result[key] = usage[key];
  return result;
}
async function handle(action, request, id) {
  try { return await action(request, id); }
  catch (error) {
    return json({ error: error instanceof InspectorError ? error.message : "Inspector request failed. No automatic retry was performed.", ...(error instanceof InspectorError ? error.extra : {}) }, error instanceof InspectorError ? error.status : 500);
  }
}
export async function inspectRequest(request, id) {
  return handle(async () => {
    const context = await authorize(request);
    const source = await readSource(id);
    const targets = source.draft ? await configuredTargets(context.settings, source.draft) : [];
    const db = await getAdapter();
    return json({ detail: redactInspectorValue(source.detail), draft: source.draft, endpoint: source.endpoint, format: source.format, replayable: source.replayable, reasons: source.reasons, targets, revealToken: source.replayable ? await createReveal(db, context, source) : null });
  }, request, id);
}
export async function replayRequest(request, id) {
  return handle(async () => {
    const context = await authorize(request);
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) fail(415, "Replay requires application/json.");
    const input = await boundedJson(request.body, INSPECTOR_MAX_BYTES + 8192, request.signal);
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !["revealToken", "submissionId", "body", "enabledSections"].includes(key))) fail(400, "Invalid replay submission.");
    if (typeof input.submissionId !== "string" || !UUID.test(input.submissionId)) fail(400, "A unique UUID submission id is required.");
    if (!Array.isArray(input.enabledSections) || input.enabledSections.length > INSPECTOR_SECTIONS.length || input.enabledSections.some((section) => !INSPECTOR_SECTIONS.includes(section)) || new Set(input.enabledSections).size !== input.enabledSections.length) fail(400, "Invalid enabled sections.");
    const source = await readSource(id);
    if (!source.replayable || !source.draft) fail(409, "The complete original request is unavailable or read-only.");
    const db = await getAdapter();
    await verifyReveal(db, input.revealToken, context, source);
    const validation = validateInspectorDraft(input.body, source.format);
    if (!validation.valid) fail(400, "Replay validation failed.", { errors: validation.errors });
    const changedSections = inspectorChangedSections(source.draft, validation.body, source.format);
    if (changedSections.some((section) => !input.enabledSections.includes(section))) fail(400, "Enable each section before changing or removing it.");
    const targets = await configuredTargets(context.settings, validation.body);
    if (!targets.some((target) => target.id === validation.body.model)) fail(400, "The selected target is not currently configured and enabled for this request.");
    if (!["auto", "auto:fast", "auto:reliable"].includes(validation.body.model)) {
      const resolved = await getModelInfo(validation.body.model);
      if (!resolved?.provider || ["devin-cli", "cursor"].includes(resolved.provider) || !targets.some((target) => target.id === `${resolved.provider}/${resolved.model}`)) fail(400, "The selected route no longer resolves to an enabled configured target.");
    }
    const claimInfo = claim(db, context, source, input.submissionId, validation.body.model, changedSections);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    request.signal.addEventListener("abort", onAbort, { once: true });
    if (request.signal.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    // A provider that is slow to honor abort must not allow the session lease
    // to expire while its original request is still running.
    const heartbeat = setInterval(() => {
      try {
        db.run("UPDATE kv SET value = ? WHERE scope = ? AND key = ? AND json_extract(value, '$.replayId') = ?", [JSON.stringify({ replayId: claimInfo.replayId, expiresAtMs: Date.now() + TIMEOUT_MS + 60000 }), LEASES, context.sessionHash, claimInfo.replayId]);
      } catch { controller.abort(); }
    }, 30000);
    heartbeat.unref?.();
    let auditStatus = "failed";
    let usage = {};
    try {
      if (controller.signal.aborted) fail(499, "Replay was cancelled. This submission will not be retried.");
      // Direct server wrapper establishes the privacy context. No client-settable
      // replay marker, captured credential, cookie, or upstream URL is forwarded.
      const { handleInspectorReplay } = await import("@/sse/handlers/chat.js");
      const internal = new Request(`http://localhost${source.endpoint}`, { method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/json", "X-9R-Cache": "false" }, body: JSON.stringify(validation.body), signal: controller.signal });
      const response = await handleInspectorReplay(internal);
      const contentType = response.headers.get("content-type") || "";
      if (!contentType.toLowerCase().includes("application/json")) { await response.body?.cancel(); fail(502, "The replay did not return a non-streaming JSON response."); }
      let result;
      try { result = await boundedJson(response.body, MAX_RESPONSE_BYTES, controller.signal); }
      catch (error) { if (controller.signal.aborted) throw error; fail(502, "Replay response was invalid or exceeded the size limit."); }
      usage = usageNumbers(result);
      auditStatus = response.ok ? "success" : "upstream-error";
      return json({ response: redactInspectorValue(result), status: response.status, replayId: claimInfo.replayId, usage });
    } catch (error) {
      if (controller.signal.aborted) { auditStatus = "cancelled"; fail(499, "Replay was cancelled or timed out. This submission will not be retried.", { replayId: claimInfo.replayId }); }
      if (error instanceof InspectorError) throw error;
      fail(502, "Replay failed. This submission will not be retried.", { replayId: claimInfo.replayId });
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
      request.signal.removeEventListener("abort", onAbort);
      complete(db, context, claimInfo, auditStatus, usage);
    }
  }, request, id);
}
