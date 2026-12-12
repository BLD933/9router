// Shared with the dashboard: no server imports, credentials, or transport side effects.
export const INSPECTOR_REDACTED = "[REDACTED]";
export const INSPECTOR_SECTIONS = ["model", "system", "messages", "tools", "parameters"];
export const INSPECTOR_MAX_BYTES = 512 * 1024;
const owns = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const object = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const credentialKey = (key) => /^(?:authorization|proxy.?authorization|cookie|set.?cookie|(?:x[-_])?api[-_]?key|(?:x[-_])?(?:access[-_]?|refresh[-_]?|id[-_]?|auth[-_]?)?token|client[-_]?secret|password|passwd|secret|secret[-_]?key|private[-_]?key|session[-_]?(?:token|cookie))$/i.test(key);
const forbiddenKeys = new Set(["__proto__", "prototype", "constructor"]);

function redactString(value) {
  return value
    .replace(/\b(?:Bearer|Basic)\s+[a-z0-9+/_.=:-]+/gi, INSPECTOR_REDACTED)
    .replace(/\bsk-(?:proj-|ant-api\d+-)?[a-z0-9_-]{12,}/gi, INSPECTOR_REDACTED)
    .replace(/\b(?:gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|AIza[a-z0-9_-]{25,}|AKIA[A-Z0-9]{16})\b/gi, INSPECTOR_REDACTED)
    .replace(/\beyJ[a-z0-9_-]+\.eyJ[a-z0-9_-]+\.[a-z0-9_-]+\b/gi, INSPECTOR_REDACTED)
    .replace(/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----/g, INSPECTOR_REDACTED)
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, `$1${INSPECTOR_REDACTED}@`)
    .replace(/([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|signature)=)[^&#\s"']+/gi, `$1${INSPECTOR_REDACTED}`)
    .replace(/\b((?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|client[_-]?secret|secret|password)\s*[=:]\s*)["']?[^\s,"';}]+["']?/gi, `$1${INSPECTOR_REDACTED}`);
}

function knownCredentialValues(value, depth = 0, inHeaders = false, found = new Set()) {
  if (!value || typeof value !== "object" || depth > 48) return found;
  for (const [key, child] of Object.entries(value)) {
    const sensitive = credentialKey(key) || (inHeaders && !/^(?:content-type|content-length|accept|accept-encoding|user-agent|anthropic-version|date|server|connection)$/i.test(key));
    if (sensitive && typeof child === "string" && child.length >= 6) {
      found.add(child);
      const bare = child.replace(/^(?:Bearer|Basic)\s+/i, "");
      if (bare.length >= 6) found.add(bare);
    }
    knownCredentialValues(child, depth + 1, /headers$/i.test(key), found);
  }
  return found;
}

export function redactInspectorValue(value, depth = 0, secrets = null) {
  if (depth > 64) return INSPECTOR_REDACTED;
  const known = secrets || [...knownCredentialValues(value)].sort((a, b) => b.length - a.length);
  if (typeof value === "string") {
    let safe = value;
    for (const secret of known) safe = safe.split(secret).join(INSPECTOR_REDACTED);
    return redactString(safe);
  }
  if (Array.isArray(value)) return value.map((item) => redactInspectorValue(item, depth + 1, known));
  if (!object(value)) return value;
  const safe = {};
  for (const [key, child] of Object.entries(value)) {
    if (forbiddenKeys.has(key)) continue;
    Object.defineProperty(safe, redactString(key), { enumerable: true, configurable: true, writable: true,
      value: credentialKey(key) ? INSPECTOR_REDACTED : /headers$/i.test(key) && child && typeof child === "object"
        ? Object.fromEntries(Object.keys(child).map((header) => [redactString(header), INSPECTOR_REDACTED]))
        : redactInspectorValue(child, depth + 1, known) });
  }
  return safe;
}

export function inspectorSections(body = {}, format = "openai") {
  const system = format === "claude" ? ["system"] : format === "openai-responses" ? ["instructions", ...(Array.isArray(body?.input) ? ["input"] : [])] : ["messages"];
  const messages = format === "openai-responses" ? ["input"] : ["messages"];
  const tools = ["tools", "tool_choice", "parallel_tool_calls", "functions", "function_call"];
  const fixed = new Set(["model", ...system, ...messages, ...tools]);
  return { model: ["model"], system, messages, tools, parameters: Object.keys(body || {}).filter((key) => !fixed.has(key)) };
}

export function inspectorStableString(value) {
  if (Array.isArray(value)) return `[${value.map(inspectorStableString).join(",")}]`;
  if (object(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${inspectorStableString(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

// Array indices are not semantic locks: system/developer and conversation are
// independently editable even though they share an OpenAI wire array.
export function inspectorSectionValue(body, format, section) {
  const result = {};
  for (const field of inspectorSections(body, format)[section] || []) {
    if (!owns(body, field)) continue;
    const shared = field === "messages" || (field === "input" && Array.isArray(body.input));
    result[field] = shared && (section === "system" || section === "messages")
      ? body[field].filter((item) => ["system", "developer"].includes(item?.role) === (section === "system"))
      : body[field];
  }
  return result;
}

export function inspectorChangedSections(source, candidate, format) {
  return INSPECTOR_SECTIONS.filter((section) => inspectorStableString(inspectorSectionValue(source, format, section)) !== inspectorStableString(inspectorSectionValue(candidate, format, section)));
}

const COMMON_PARAMS = ["stream", "temperature", "top_p", "top_k", "max_tokens", "max_completion_tokens", "max_output_tokens", "stop", "stop_sequences", "seed", "presence_penalty", "frequency_penalty", "n", "logprobs", "top_logprobs", "logit_bias", "response_format", "reasoning", "reasoning_effort", "thinking", "enable_thinking", "metadata", "user", "store", "service_tier", "verbosity", "text", "prediction", "stream_options", "modalities", "context_management"];
const TEXT_TYPES = new Set(["text", "input_text", "output_text"]);

export function validateInspectorDraft(input, format = "openai") {
  const errors = [];
  const warnings = [];
  const error = (message) => { if (!errors.includes(message)) errors.push(message); };
  if (!object(input)) return { valid: false, errors: ["Request must be a JSON object."], warnings, body: null };
  if (!["openai", "openai-responses", "claude"].includes(format)) error("Unsupported request format.");
  let encoded;
  try { encoded = JSON.stringify(input); } catch { error("Request must contain JSON values only."); }
  if (!encoded || encoded.length > INSPECTOR_MAX_BYTES) error("Request exceeds the inspector size limit.");
  let nodes = 0;
  function walk(value, depth = 0) {
    if (++nodes > 30000 || depth > 40) { error("Request is too deeply nested or complex."); return; }
    if (typeof value === "string") {
      if (value.includes(INSPECTOR_REDACTED) || redactString(value) !== value) error("Replace or remove redacted credentials before sending.");
      if (/\b(?:password|secret|credential|token|api.?key)\b/i.test(value) && !warnings.length) warnings.push("Potential sensitive text remains. Review the complete request before sending; redaction is not exhaustive.");
      if (/data:(?:image|audio|video|application\/(?:pdf|octet-stream))/i.test(value)) error("Media and file content are not supported for replay.");
    } else if (Array.isArray(value)) {
      for (const child of value) walk(child, depth + 1);
    } else if (object(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (forbiddenKeys.has(key)) error("Unsafe object keys are not supported.");
        if (credentialKey(key)) error("Remove credential fields before sending.");
        walk(child, depth + 1);
      }
    } else if (typeof value === "number" && !Number.isFinite(value)) error("Numbers must be finite.");
    else if (value !== null && !["number", "boolean"].includes(typeof value)) error("Request must contain JSON values only.");
  }
  walk(input);
  const allowed = new Set(["model", "messages", "input", "instructions", "system", "tools", "tool_choice", "parallel_tool_calls", "functions", "function_call", ...COMMON_PARAMS]);
  for (const key of Object.keys(input)) if (!allowed.has(key)) error("Unknown fields and routing overrides are not supported.");
  if (typeof input.model !== "string" || !input.model.trim() || input.model.length > 240 || /[\s\\?#@]|:\/\//.test(input.model)) error("Choose a configured model target, not a URL or credential.");
  if (input.n !== undefined && input.n !== 1) error("Only one completion is supported.");
  if (input.store !== undefined && typeof input.store !== "boolean") error("Store must be a boolean.");
  if (input.modalities !== undefined && (!Array.isArray(input.modalities) || input.modalities.some((v) => v !== "text"))) error("Media and file content are not supported for replay.");
  const capName = format === "openai-responses" ? "max_output_tokens" : format === "claude" ? "max_tokens" : owns(input, "max_completion_tokens") ? "max_completion_tokens" : "max_tokens";
  if (!Number.isInteger(input[capName]) || input[capName] < 1 || input[capName] > 16384) error("Set an output token cap between 1 and 16384.");
  for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) if (owns(input, key) && (!Number.isInteger(input[key]) || input[key] < 1 || input[key] > 16384)) error("Set an output token cap between 1 and 16384.");
  for (const key of ["temperature", "top_p", "top_k", "presence_penalty", "frequency_penalty", "seed", "top_logprobs"]) if (owns(input, key) && (typeof input[key] !== "number" || !Number.isFinite(input[key]))) error("Sampling parameters must be finite numbers.");
  if (input.temperature !== undefined && (input.temperature < 0 || input.temperature > 2)) error("Temperature must be between 0 and 2.");
  if (input.top_p !== undefined && (input.top_p < 0 || input.top_p > 1)) error("Top p must be between 0 and 1.");
  const calls = new Set();
  function textBlocks(content, kind) {
    if (typeof content === "string") return;
    if (!Array.isArray(content)) { error("Message content must be text or supported text/tool blocks."); return; }
    for (const block of content) {
      if (!object(block)) { error("Content blocks must be objects."); continue; }
      if (TEXT_TYPES.has(block.type)) {
        if (typeof block.text !== "string") error("Text blocks must contain text.");
        if (Object.keys(block).some((key) => !["type", "text", "cache_control", "annotations", "logprobs"].includes(key))) error("Unsupported content block fields.");
      } else if (kind === "claude" && block.type === "tool_use") {
        if (typeof block.id !== "string" || !block.id || !validName(block.name) || !object(block.input)) error("Tool uses require an id, name, and object input.");
        else calls.add(block.id);
        if (Object.keys(block).some((key) => !["type", "id", "name", "input", "cache_control"].includes(key))) error("Unsupported tool-use fields.");
      } else if (kind === "claude" && block.type === "tool_result") {
        if (typeof block.tool_use_id !== "string" || !calls.has(block.tool_use_id)) error("Tool results must reference an earlier tool call.");
        textBlocks(block.content, "result");
        if (Object.keys(block).some((key) => !["type", "tool_use_id", "content", "is_error", "cache_control"].includes(key))) error("Unsupported tool-result fields.");
      } else error("Media and unsupported content blocks are read-only.");
    }
  }
  function validName(value) { return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value); }
  function chatMessages(messages, kind) {
    if (!Array.isArray(messages) || !messages.length) { error("Provide a nonempty conversation array."); return; }
    for (const message of messages) {
      if (!object(message) || !["system", "developer", "user", "assistant", "tool", "function"].includes(message.role)) { error("Unsupported message role or shape."); continue; }
      if (kind === "claude" && !["user", "assistant"].includes(message.role)) error("Claude conversation roles must be user or assistant.");
      if (Object.keys(message).some((key) => !["role", "content", "name", "tool_calls", "tool_call_id", "function_call", "refusal", "type", "id", "status"].includes(key))) error("Unsupported message fields.");
      if (message.content !== null || !message.tool_calls?.length) textBlocks(message.content, kind);
      if (message.tool_calls !== undefined) {
        if (!Array.isArray(message.tool_calls) || message.role !== "assistant") error("Tool calls belong to assistant messages.");
        else for (const call of message.tool_calls) {
          if (!object(call) || call.type !== "function" || typeof call.id !== "string" || !call.id || !validName(call.function?.name) || typeof call.function?.arguments !== "string") error("Unsupported function call history.");
          else calls.add(call.id);
        }
      }
      if (message.role === "tool" && (typeof message.tool_call_id !== "string" || !calls.has(message.tool_call_id))) error("Tool results must reference an earlier tool call.");
      if (message.role === "function" || message.function_call !== undefined) error("Legacy function history is not supported; use tool calls.");
    }
  }
  if (format === "openai-responses") {
    if (owns(input, "messages") || owns(input, "system")) error("Keep the original Responses wire format.");
    if (input.instructions !== undefined && typeof input.instructions !== "string") error("Instructions must be text.");
    if (typeof input.input !== "string") {
      if (!Array.isArray(input.input) || !input.input.length) error("Provide text or a nonempty Responses input array.");
      else for (const item of input.input) {
        if (!object(item)) { error("Unsupported Responses input item."); continue; }
        if (item.type === "function_call") {
          if (typeof item.call_id !== "string" || !validName(item.name) || typeof item.arguments !== "string") error("Unsupported function call history.");
          else calls.add(item.call_id);
        } else if (item.type === "function_call_output") {
          if (!calls.has(item.call_id) || typeof item.output !== "string") error("Tool results must reference an earlier call and contain text.");
        } else if ((!item.type || item.type === "message") && ["system", "developer", "user", "assistant"].includes(item.role)) textBlocks(item.content, "responses");
        else error("Media and unsupported Responses items are read-only.");
      }
    }
  } else {
    if (owns(input, "input") || owns(input, "instructions")) error("Keep the original chat wire format.");
    chatMessages(input.messages, format);
    if (format === "claude" && input.system !== undefined) textBlocks(input.system, "system");
    if (format === "openai" && owns(input, "system")) error("OpenAI system prompts must remain in messages.");
  }
  if (input.tools !== undefined) {
    if (!Array.isArray(input.tools) || input.tools.length > 128) error("Tools must be an array of at most 128 function definitions.");
    else for (const tool of input.tools) {
      const definition = format === "openai" ? tool?.function : tool;
      if (!object(tool) || (format !== "claude" && tool.type !== "function") || !validName(definition?.name)) error("Only function tool definitions are supported; tools never execute here.");
      const schema = format === "claude" ? definition?.input_schema : definition?.parameters;
      if (schema !== undefined && !object(schema)) error("Tool schemas must be JSON objects.");
      if (format === "claude" && !object(schema)) error("Claude tools require an input schema.");
      const toolFields = format === "openai" ? ["type", "function"] : format === "claude" ? ["name", "description", "input_schema", "cache_control"] : ["type", "name", "description", "parameters", "strict"];
      if (object(tool) && Object.keys(tool).some((key) => !toolFields.includes(key))) error("Unsupported tool definition fields.");
      if (format === "openai" && object(definition) && Object.keys(definition).some((key) => !["name", "description", "parameters", "strict"].includes(key))) error("Unsupported function definition fields.");
    }
  }
  if (input.functions !== undefined || input.function_call !== undefined) error("Legacy function controls are not supported.");
  if (input.tool_choice !== undefined) {
    const choice = input.tool_choice;
    if (!(typeof choice === "string" && ["auto", "none", "required", "any"].includes(choice)) && !(object(choice) && ["auto", "none", "any", "tool", "function"].includes(choice.type))) error("Unsupported tool choice.");
  }
  if (input.parallel_tool_calls !== undefined && typeof input.parallel_tool_calls !== "boolean") error("Parallel tool calls must be a boolean.");
  if (errors.length) return { valid: false, errors, warnings, body: null };
  return { valid: true, errors, warnings, body: { ...JSON.parse(encoded), stream: false } };
}
