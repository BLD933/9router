import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { PROVIDERS } from "open-sse/config/providers.js";
import { resolveProviderAlias } from "open-sse/services/model.js";
import { validateProviderQuirks } from "open-sse/services/providerQuirks.js";

export const dynamic = "force-dynamic";

const MAX_HEADERS = 20;
const MAX_HEADER_VALUE_LENGTH = 8192;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const BLOCKED_HEADERS = new Set([
  "__proto__", "prototype", "constructor", "host", "content-length", "content-type", "connection",
  "transfer-encoding", "authorization", "proxy-authorization", "cookie", "set-cookie",
]);
const QUIRK_KEYS = ["authHeader", "customHeaders", "bodyOverrides"];

function normalizeOverride(payload, current = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { error: "Override payload must be an object" };
  const allowed = new Set(["headers", ...QUIRK_KEYS]);
  if (Object.keys(payload).some((key) => !allowed.has(key))) return { error: "Unknown provider override field" };
  if (Object.keys(payload).length === 0) return { override: null };
  const out = { ...current };

  if (Object.hasOwn(payload, "headers")) {
    const headers = payload.headers;
    if (headers !== null && (typeof headers !== "object" || Array.isArray(headers))) return { error: "headers must be an object" };
    const entries = Object.entries(headers || {}).filter(([, value]) => value !== "" && value != null);
    if (entries.length > MAX_HEADERS) return { error: `Too many headers (max ${MAX_HEADERS})` };
    const clean = Object.create(null);
    const seen = new Set();
    let bytes = 0;
    for (const [name, value] of entries) {
      const lower = name.toLowerCase();
      if (!HEADER_NAME_RE.test(name) || BLOCKED_HEADERS.has(lower)) return { error: `Invalid header name: ${name}` };
      if (seen.has(lower)) return { error: `Duplicate header name: ${name}` };
      if (typeof value !== "string" || /[\r\n]/.test(value)) return { error: `Invalid value for header ${name}` };
      if (value.length > MAX_HEADER_VALUE_LENGTH) return { error: `Header ${name} value too long (max ${MAX_HEADER_VALUE_LENGTH})` };
      bytes += new TextEncoder().encode(name + value).length;
      if (bytes > 8192) return { error: "Headers are too large" };
      clean[name] = value;
      seen.add(lower);
    }
    if (Object.keys(clean).length) out.headers = clean;
    else delete out.headers;
  }

  const supplied = {};
  for (const key of QUIRK_KEYS) {
    if (Object.hasOwn(payload, key) && payload[key] !== null) supplied[key] = payload[key];
  }
  const checked = validateProviderQuirks(supplied);
  if (checked.error) return checked;
  for (const key of QUIRK_KEYS) {
    if (!Object.hasOwn(payload, key)) continue;
    const value = payload[key] === null ? null : checked.value[key];
    if (value === null || (key === "customHeaders" && Object.keys(value || {}).length === 0) || (key === "bodyOverrides" && Object.keys(value || {}).length === 0)) delete out[key];
    else out[key] = value;
  }

  return { override: Object.keys(out).length ? out : null };
}

async function readOverrides() {
  const settings = await getSettings();
  return settings.providerOverrides || {};
}

export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const canonical = resolveProviderAlias(id);
    if (["__proto__", "prototype", "constructor"].includes(canonical)) return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
    const override = (await readOverrides())[canonical] || {};
    return NextResponse.json({
      headers: override.headers || {},
      authHeader: override.authHeader || null,
      customHeaders: override.customHeaders || {},
      bodyOverrides: override.bodyOverrides || {},
      builtinHeaders: PROVIDERS[canonical]?.headers || {},
    });
  } catch (error) {
    console.log("Error getting provider overrides:", error);
    return NextResponse.json({ error: "Failed to get overrides" }, { status: 500 });
  }
}

export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const canonical = resolveProviderAlias(id);
    if (["__proto__", "prototype", "constructor"].includes(canonical)) return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
    const body = await request.json().catch(() => ({}));
    const current = await readOverrides();
    const { override, error } = normalizeOverride(body, current[canonical] || {});
    if (error) return NextResponse.json({ error }, { status: 400 });
    const next = { ...current };
    if (override) next[canonical] = override;
    else delete next[canonical];
    await updateSettings({ providerOverrides: next });
    return NextResponse.json({
      headers: override?.headers || {},
      authHeader: override?.authHeader || null,
      customHeaders: override?.customHeaders || {},
      bodyOverrides: override?.bodyOverrides || {},
    });
  } catch (error) {
    console.log("Error saving provider overrides:", error);
    return NextResponse.json({ error: "Failed to save overrides" }, { status: 500 });
  }
}
