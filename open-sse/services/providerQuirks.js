const FORBIDDEN_DATA_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const FORBIDDEN_HEADERS = new Set(["__proto__", "prototype", "constructor", "host", "content-length", "transfer-encoding", "connection", "cookie", "proxy-authorization", "set-cookie"]);
const FORBIDDEN_CUSTOM_HEADERS = new Set([...FORBIDDEN_HEADERS, "authorization"]);
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MAX_HEADERS = 32;
const MAX_HEADER_VALUE_LENGTH = 8192;
const MAX_HEADER_BYTES = 8192;
// An API key pasted into a header-NAME field (observed in the wild: a 67-char
// sk-... key stored as authHeader.header) passes HEADER_NAME_RE yet makes the
// executor emit a header literally named by the secret, so the upstream never
// sees Authorization and answers 401. Real header names are short words;
// reject credential-shaped names and length over 64 at validation, and ignore
// them at apply time so already-stored bad rows fall back to default auth.
const SECRET_LIKE_HEADER_PREFIXES = ["sk-", "sk_", "pk-", "pk_", "rk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "aiza", "akia", "xai-", "gsk_", "hf_", "r8_", "pplx-", "glpat-", "npm_", "dapi", "dup_"];

export function isSecretLikeHeaderName(name) {
  if (typeof name !== "string" || !name) return false;
  if (name.length > 64) return true;
  const lower = name.toLowerCase();
  return SECRET_LIKE_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function cloneSafeJson(value, depth = 0) {
  if (depth > 32) throw new Error("bodyOverrides.inject is too deeply nested");
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
  if (Array.isArray(value)) return value.map((item) => cloneSafeJson(item, depth + 1));
  if (!value || typeof value !== "object") throw new Error("bodyOverrides.inject must contain JSON values");
  const result = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_DATA_KEYS.has(key)) throw new Error("bodyOverrides.inject contains a forbidden key");
    result[key] = cloneSafeJson(item, depth + 1);
  }
  return result;
}

export function validateProviderQuirks(value) {
  if (value == null) return { value: {} };
  if (typeof value !== "object" || Array.isArray(value)) return { error: "provider quirks must be an object" };
  const out = Object.create(null);
  if (value.authHeader !== undefined) {
    const auth = value.authHeader;
    if (!auth || typeof auth !== "object" || Array.isArray(auth) || Object.keys(auth).some((key) => key !== "header" && key !== "scheme") || typeof auth.header !== "string" || auth.header.length > 128 || !HEADER_NAME_RE.test(auth.header) || FORBIDDEN_HEADERS.has(auth.header.toLowerCase())) return { error: "Invalid authHeader" };
    if (isSecretLikeHeaderName(auth.header)) return { error: "Invalid authHeader: header name looks like an API key. Use a header name such as Authorization or api-key, and put the key in the API key field." };
    if (auth.scheme !== "bearer" && auth.scheme !== "raw") return { error: "authHeader.scheme must be bearer or raw" };
    out.authHeader = { header: auth.header, scheme: auth.scheme };
  }
  if (value.customHeaders !== undefined) {
    const h = value.customHeaders;
    if (!h || typeof h !== "object" || Array.isArray(h)) return { error: "customHeaders must be an object" };
    const entries = Object.entries(h);
    if (entries.length > MAX_HEADERS) return { error: `Too many custom headers (max ${MAX_HEADERS})` };
    let bytes = 0;
    const seen = new Set();
    const clean = Object.create(null);
    for (const [name, val] of entries) {
      const lower = name.toLowerCase();
      if (name.length > 128 || !HEADER_NAME_RE.test(name) || FORBIDDEN_CUSTOM_HEADERS.has(lower) || seen.has(lower)) return { error: `Invalid custom header name: ${name}` };
      if (isSecretLikeHeaderName(name)) return { error: "Invalid custom header name: header name looks like an API key" };
      if (typeof val !== "string" || /[\x00-\x08\x0a-\x1f\x7f]/.test(val) || val.length > MAX_HEADER_VALUE_LENGTH) return { error: `Invalid custom header value: ${name}` };
      seen.add(lower);
      bytes += new TextEncoder().encode(name + val).length;
      if (bytes > MAX_HEADER_BYTES) return { error: "Custom headers are too large" };
      clean[name] = val;
    }
    out.customHeaders = clean;
  }
  if (value.bodyOverrides !== undefined) {
    const b = value.bodyOverrides;
    if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((key) => key !== "inject" && key !== "strip")) return { error: "bodyOverrides must be an object" };
    const body = Object.create(null);
    if (b.inject !== undefined) {
      if (!b.inject || typeof b.inject !== "object" || Array.isArray(b.inject)) return { error: "bodyOverrides.inject must be an object" };
      try {
        body.inject = cloneSafeJson(b.inject);
        if (JSON.stringify(body.inject).length > 16384) return { error: "bodyOverrides.inject is too large" };
      } catch (error) {
        return { error: error.message };
      }
    }
    if (b.strip !== undefined) {
      if (!Array.isArray(b.strip) || b.strip.length > 64 || b.strip.some((k) => typeof k !== "string" || k.length > 128 || FORBIDDEN_DATA_KEYS.has(k))) return { error: "bodyOverrides.strip must be a safe string array" };
      body.strip = [...new Set(b.strip)];
    }
    out.bodyOverrides = body;
  }
  return { value: out };
}

export function applyBodyOverrides(body, typeQuirks, nodeQuirks) {
  if (!typeQuirks?.bodyOverrides && !nodeQuirks?.bodyOverrides) return body;
  const result = { ...(body || {}) };
  // Apply each layer completely so a node injection can restore a type-stripped field.
  for (const layer of [typeQuirks?.bodyOverrides, nodeQuirks?.bodyOverrides]) {
    Object.assign(result, layer?.inject || {});
    for (const key of layer?.strip || []) delete result[key];
  }
  return result;
}

export function applyHeaderQuirks(headers, credentials, typeQuirks, nodeQuirks) {
  const result = { ...headers };
  const remove = (name) => {
    const lower = name.toLowerCase();
    for (const key of Object.keys(result)) if (key.toLowerCase() === lower) delete result[key];
  };
  const set = (name, value) => { remove(name); result[name] = value; };
  for (const [name, value] of Object.entries(typeQuirks?.headers || {})) set(name, value);
  const auth = nodeQuirks?.authHeader || typeQuirks?.authHeader;
  const token = credentials?.apiKey || credentials?.accessToken || "";
  // Stored bad rows (key pasted as header name) must not clobber default auth;
  // ignoring the quirk here repairs them at runtime without DB surgery.
  if (auth && auth.header && !isSecretLikeHeaderName(auth.header) && !(token && auth.header === token)) {
    if (auth.header.toLowerCase() !== "authorization") remove("authorization");
    set(auth.header, auth.scheme === "bearer" ? `Bearer ${token}` : token);
  }
  for (const source of [typeQuirks?.customHeaders, nodeQuirks?.customHeaders]) {
    for (const [name, value] of Object.entries(source || {})) {
      if (isSecretLikeHeaderName(name) || (token && name === token)) continue;
      set(name, value);
    }
  }
  return result;
}
