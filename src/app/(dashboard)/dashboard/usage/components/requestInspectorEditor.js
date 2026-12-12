import { inspectorSections } from "@/lib/services/requestInspector.js";

export const INSPECTOR_SECTION_NAMES = ["system", "messages", "tools", "model", "parameters"];
const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const isSystem = (message) => message?.role === "system" || message?.role === "developer";
const owns = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

// System and conversation share one wire array; preserve the locked subset in place.
function historyKey(body) {
  if (Array.isArray(body?.messages)) return "messages";
  if (Array.isArray(body?.input)) return "input";
  return null;
}

export function readInspectorSection(body, format, section) {
  const result = {};
  const fields = inspectorSections(body, format)[section] || [];
  const shared = historyKey(body);
  for (const field of fields) {
    if (!owns(body, field)) continue;
    result[field] = shared === field && (section === "system" || section === "messages")
      ? body[field].filter((message) => isSystem(message) === (section === "system"))
      : body[field];
  }
  return clone(result);
}

export function replaceInspectorSection(body, format, section, replacement, layout = body) {
  if (!replacement || typeof replacement !== "object" || Array.isArray(replacement)) {
    throw new Error("Section must be a JSON object. Use Remove section to delete it.");
  }
  const next = clone(body);
  const allowed = new Set([
    ...(inspectorSections(body, format)[section] || []),
    ...(inspectorSections({ ...body, ...replacement }, format)[section] || []),
  ]);
  for (const key of Object.keys(replacement)) {
    if (!allowed.has(key)) throw new Error(`${key} does not belong to ${section}.`);
  }
  const shared = historyKey(body) || historyKey(layout);
  for (const field of allowed) {
    if (field === shared && (section === "system" || section === "messages")) {
      const items = replacement[field] ?? [];
      if (!Array.isArray(items) || items.some((item) => isSystem(item) !== (section === "system"))) {
        throw new Error("Keep system/developer messages in System; all other history in Messages.");
      }
      let index = 0;
      let otherIndex = 0;
      const others = (body[field] || []).filter((item) => isSystem(item) !== (section === "system"));
      next[field] = (layout[field] || []).flatMap((item) => {
        if (isSystem(item) !== (section === "system")) return otherIndex < others.length ? [clone(others[otherIndex++])] : [];
        return index < items.length ? [clone(items[index++])] : [];
      });
      next[field].push(...clone(items.slice(index)), ...clone(others.slice(otherIndex)));
    } else if (owns(replacement, field)) {
      next[field] = clone(replacement[field]);
    } else {
      delete next[field];
    }
  }
  return next;
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

export function inspectorValuesEqual(a, b) {
  return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
}

export function assertInspectorRawLocks(original, candidate, format, enabledSections) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("Request must be a JSON object.");
  }
  for (const section of INSPECTOR_SECTION_NAMES) {
    if (!enabledSections.includes(section) && !inspectorValuesEqual(
      readInspectorSection(original, format, section),
      readInspectorSection(candidate, format, section),
    )) throw new Error(`Enable editing for ${section} before changing it in raw JSON.`);
  }
  return candidate;
}

export function inspectorSystemPrompts(body) {
  const prompts = [];
  for (const field of ["system", "instructions"]) {
    if (typeof body?.[field] === "string") prompts.push({ path: [field], text: body[field] });
    if (Array.isArray(body?.[field])) body[field].forEach((block, index) => {
      if (typeof block?.text === "string") prompts.push({ path: [field, index, "text"], text: block.text });
    });
  }
  for (const field of ["messages", "input"]) {
    if (!Array.isArray(body?.[field])) continue;
    body[field].forEach((message, index) => {
      if (!isSystem(message)) return;
      if (typeof message.content === "string") prompts.push({ path: [field, index, "content"], text: message.content });
      if (Array.isArray(message.content)) message.content.forEach((block, blockIndex) => {
        if (typeof block?.text === "string") prompts.push({ path: [field, index, "content", blockIndex, "text"], text: block.text });
      });
    });
  }
  return prompts;
}
