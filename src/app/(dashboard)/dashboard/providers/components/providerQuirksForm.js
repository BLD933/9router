import { isSecretLikeHeaderName } from "open-sse/services/providerQuirks.js";

export const EMPTY_PROVIDER_QUIRKS_FORM = {
  authHeaderName: "",
  authHeaderScheme: "bearer",
  customHeadersJson: "{}",
  bodyInjectJson: "{}",
  bodyStripText: "",
};

export function providerQuirksFormFrom(source = {}) {
  return {
    authHeaderName: source.authHeader?.header || "",
    authHeaderScheme: source.authHeader?.scheme === "raw" ? "raw" : "bearer",
    customHeadersJson: JSON.stringify(source.customHeaders || {}, null, 2),
    bodyInjectJson: JSON.stringify(source.bodyOverrides?.inject || {}, null, 2),
    bodyStripText: (source.bodyOverrides?.strip || []).join(", "),
  };
}

function parseObject(text, fieldName) {
  let parsed;
  try {
    parsed = JSON.parse(text || "{}");
  } catch {
    throw new Error(`${fieldName} must be valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${fieldName} must be a JSON object`);
  return parsed;
}

export function parseProviderQuirksForm(form) {
  const customHeaders = parseObject(form.customHeadersJson, "Custom headers");
  const authHeaderName = form.authHeaderName.trim();
  if (isSecretLikeHeaderName(authHeaderName)) throw new Error("Auth header name looks like an API key. Enter a header name such as Authorization or api-key, and put the key in the API key field.");
  if (Object.keys(customHeaders).some((name) => isSecretLikeHeaderName(name))) throw new Error("A custom header name looks like an API key.");
  const inject = parseObject(form.bodyInjectJson, "Body fields to inject");
  const strip = [...new Set(form.bodyStripText.split(/[\n,]/).map((key) => key.trim()).filter(Boolean))];
  return {
    authHeader: form.authHeaderName.trim()
      ? { header: form.authHeaderName.trim(), scheme: form.authHeaderScheme }
      : null,
    customHeaders,
    bodyOverrides: Object.keys(inject).length || strip.length ? { inject, strip } : null,
  };
}
