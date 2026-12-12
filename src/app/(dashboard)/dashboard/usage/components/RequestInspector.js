"use client";

import { useEffect, useRef, useState } from "react";
import { validateInspectorDraft } from "@/lib/services/requestInspector.js";
import {
  INSPECTOR_SECTION_NAMES, assertInspectorRawLocks, inspectorSystemPrompts,
  inspectorValuesEqual, readInspectorSection, replaceInspectorSection,
} from "./requestInspectorEditor";

const pretty = (value) => JSON.stringify(value, null, 2) ?? "[Not recorded]";
const inputClass = "w-full min-w-0 rounded-lg border border-black/15 bg-surface p-3 text-sm text-text-main dark:border-white/20 disabled:opacity-60";
const buttonClass = "rounded-lg border border-black/15 px-3 py-2 text-sm font-medium text-text-main hover:bg-black/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/20";
const labels = { system: "System prompt", messages: "Messages / tool history", tools: "Tool definitions (never executed)", model: "Model / target", parameters: "Parameters" };

function JsonView({ value }) {
  return <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/5 p-3 text-xs dark:bg-white/5">{typeof value === "string" ? value : pretty(value)}</pre>;
}

function ToolSummary({ tools }) {
  if (!Array.isArray(tools) || tools.length === 0) return <p className="text-sm text-text-muted">No tool definitions recorded.</p>;
  return (
    <div className="space-y-2" aria-label="Readable tool definitions">
      <h5 className="text-sm font-medium">Readable tool definitions</h5>
      <ul className="space-y-2">
        {tools.map((tool, index) => {
          const definition = tool?.function || tool;
          const schema = definition?.parameters || definition?.input_schema;
          return (
            <li key={`${definition?.name || "tool"}-${index}`} className="rounded-lg bg-black/5 p-2 text-sm dark:bg-white/5">
              <div className="font-mono font-medium">{definition?.name || "Unnamed tool"}</div>
              {definition?.description && <p className="text-text-muted">{definition.description}</p>}
              {schema && <details className="mt-1"><summary className="cursor-pointer text-xs text-text-muted">Input schema</summary><JsonView value={schema} /></details>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ToolHistorySummary({ messages }) {
  if (!Array.isArray(messages)) return null;
  const entries = [];
  for (const message of messages) {
    if (message?.role === "tool" || message?.tool_calls?.length || message?.type === "function_call" || message?.type === "function_call_output") entries.push({ message });
    if (Array.isArray(message?.content)) {
      for (const block of message.content) {
        if (block?.type === "tool_use" || block?.type === "tool_result") entries.push({ message, block });
      }
    }
  }
  if (!entries.length) return <p className="text-sm text-text-muted">No tool calls or results recorded.</p>;
  return (
    <div className="space-y-2" aria-label="Readable tool history">
      <h5 className="text-sm font-medium">Readable tool history</h5>
      {entries.map(({ message, block }, index) => (
        <div key={`${message.role || message.type || "message"}-${index}`} className="rounded-lg bg-black/5 p-2 text-sm dark:bg-white/5">
          <div className="font-medium">{block?.type === "tool_result" || message.role === "tool" || message.type === "function_call_output" ? `Tool result${block?.tool_use_id || message.tool_call_id || message.call_id ? ` (${block?.tool_use_id || message.tool_call_id || message.call_id})` : ""}` : "Assistant tool call"}</div>
          {block?.type === "tool_use" && <div className="mt-1 font-mono text-xs">{block.name || "Unnamed tool"}({pretty(block.input || {})})</div>}
          {block?.type === "tool_result" && <JsonView value={block.content} />}
          {message.tool_calls?.map((call, callIndex) => <div key={call.id || callIndex} className="mt-1 font-mono text-xs">{call.function?.name || call.name || "Unnamed tool"}({call.function?.arguments || "{}"})</div>)}
          {message.type === "function_call" && <div className="mt-1 font-mono text-xs">{message.name || "Unnamed tool"}({message.arguments || "{}"})</div>}
          {!block && (message.role === "tool" || message.type === "function_call_output") && <JsonView value={message.content ?? message.output} />}
        </div>
      ))}
    </div>
  );
}

function ReplayResponse({ response }) {
  const messages = response?.choices?.map((choice) => choice.message).filter(Boolean) || [];
  if (Array.isArray(response?.output)) messages.push(...response.output);
  if (Array.isArray(response?.content)) messages.push({ content: response.content });
  const text = messages.flatMap((message) => typeof message.content === "string"
    ? [message.content]
    : Array.isArray(message.content) ? message.content.filter((block) => typeof block.text === "string").map((block) => block.text) : []);
  const calls = messages.flatMap((message) => [
    ...(message.tool_calls || []),
    ...(message.type === "function_call" ? [message] : []),
    ...(Array.isArray(message.content) ? message.content.filter((block) => block.type === "tool_use") : []),
  ]);
  return <div className="space-y-3">
    {text.map((content, index) => <JsonView key={index} value={content} />)}
    {calls.length > 0 && <div><h6 className="text-sm font-medium">Tool calls — not executed</h6><JsonView value={calls} /></div>}
    <details open={text.length === 0 && calls.length === 0}><summary className="cursor-pointer text-sm">Complete response JSON</summary><JsonView value={response} /></details>
  </div>;
}

function SectionEditor({ section, body, format, enabled, readOnly, onToggle, onReplace, onError }) {
  const serialized = pretty(readInspectorSection(body, format, section));
  const [text, setText] = useState(serialized);
  const [error, setError] = useState("");
  useEffect(() => { setText(serialized); setError(""); }, [serialized, enabled]);
  function change(value) {
    setText(value);
    try {
      const replacement = JSON.parse(value);
      onReplace(replacement);
      setError("");
      onError("");
    } catch (err) {
      setError(err.message);
      onError(err.message);
    }
  }
  return (
    <fieldset className="min-w-0 space-y-3 rounded-lg border border-black/10 p-3 dark:border-white/10">
      <legend className="px-1 font-semibold">{labels[section]}</legend>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={enabled} disabled={readOnly} onChange={(event) => onToggle(event.target.checked)} />
        Enable {labels[section].toLowerCase()} edits
      </label>
      <label className="block space-y-1 text-sm">
        <span>{labels[section]} JSON</span>
        <textarea aria-invalid={!!error} aria-describedby={error ? `inspector-${section}-error` : undefined} className={`${inputClass} font-mono text-xs`} rows={Math.min(16, Math.max(4, text.split("\n").length))} value={text} readOnly={!enabled || readOnly} spellCheck={false} onChange={(event) => change(event.target.value)} />
      </label>
      {error && <p id={`inspector-${section}-error`} role="alert" className="text-sm text-red-600">{error}</p>}
      {section === "tools" && <ToolSummary tools={readInspectorSection(body, format, section).tools} />}
      {section === "messages" && <ToolHistorySummary messages={readInspectorSection(body, format, section).messages || readInspectorSection(body, format, section).input} />}
      <button type="button" className={buttonClass} disabled={!enabled || readOnly} onClick={() => { try { onReplace({}); setError(""); onError(""); } catch (err) { setError(err.message); onError(err.message); } }}>Remove section</button>
    </fieldset>
  );
}

export default function RequestInspector({ requestId }) {
  const [inspection, setInspection] = useState(null);
  const [body, setBody] = useState(null);
  const [raw, setRaw] = useState("");
  const [enabled, setEnabled] = useState([]);
  const [editorErrors, setEditorErrors] = useState({});
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState(null);
  const active = useRef(false);
  const controller = useRef(null);
  useEffect(() => () => controller.current?.abort(), []);

  const format = inspection?.format;
  const validation = body ? validateInspectorDraft(body, format) : null;
  const capKey = format === "openai-responses" ? "max_output_tokens" : format === "claude" ? "max_tokens" : Object.hasOwn(body || {}, "max_completion_tokens") ? "max_completion_tokens" : "max_tokens";
  const cap = body?.[capKey];
  const hasCap = Number.isInteger(cap) && cap > 0 && cap <= 16384;
  const editable = !!inspection?.replayable && !sending;
  const invalidEditors = Object.values(editorErrors).filter(Boolean);
  const reasons = inspection?.reasons || [];
  const targets = inspection?.targets || [];
  const targetAllowed = targets.some((target) => target.id === body?.model);
  const canSend = editable && validation?.valid && hasCap && targetAllowed && invalidEditors.length === 0;
  const changed = body && inspection ? INSPECTOR_SECTION_NAMES.filter((section) => !inspectorValuesEqual(
    readInspectorSection(inspection.draft, format, section), readInspectorSection(body, format, section),
  )) : [];

  function updateBody(next) {
    assertInspectorRawLocks(inspection.draft, next, format, enabled);
    setBody(next);
    setRaw(pretty(next));
    setEditorErrors((previous) => ({ ...previous, raw: "" }));
  }

  async function reveal() {
    if (active.current) return;
    active.current = true;
    setLoading(true);
    setError("");
    controller.current = new AbortController();
    try {
      const response = await fetch(`/api/usage/request-details/${encodeURIComponent(requestId)}/inspect`, {
        method: "POST", cache: "no-store", signal: controller.current.signal,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Inspection failed (${response.status}).`);
      setInspection(data);
      setBody(data.draft);
      setRaw(pretty(data.draft));
      setEnabled([]);
      setEditorErrors({});
    } catch (err) {
      if (err.name !== "AbortError") setError(err.message);
    } finally {
      active.current = false;
      setLoading(false);
    }
  }

  function toggle(section, checked) {
    try {
      if (!checked) {
        const restored = replaceInspectorSection(body, format, section, readInspectorSection(inspection.draft, format, section), inspection.draft);
        setBody(restored);
        setRaw(pretty(restored));
      }
      setEnabled((previous) => checked ? [...previous, section] : previous.filter((item) => item !== section));
      setEditorErrors((previous) => ({ ...previous, [section]: "", raw: "" }));
      if (checked) setRaw(pretty(body));
    } catch (err) { setError(err.message); }
  }

  async function send() {
    if (!canSend || active.current) return;
    const target = targets.find((item) => item.id === body.model);
    if (!window.confirm(`Send a new request to ${target.label} (${body.model})?\nEndpoint: ${inspection.endpoint}\nFormat: ${format} (unchanged)\nNon-streaming; output token cap: ${cap}.\nThis consumes quota and may incur provider charges. Tools will not execute.\nReview the structured and raw differences shown below before confirming. No automatic retry.`)) return;
    active.current = true;
    setSending(true);
    setError("");
    setResult(null);
    controller.current = new AbortController();
    try {
      const response = await fetch(`/api/usage/request-details/${encodeURIComponent(requestId)}/replay`, {
        method: "POST", cache: "no-store", signal: controller.current.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revealToken: inspection.revealToken, submissionId: crypto.randomUUID(), body: validation.body, enabledSections: enabled }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(`${data.error || "Replay failed"} (${response.status}). No retry was sent.`);
      setResult(data);
    } catch (err) {
      if (err.name !== "AbortError") setError(`${err.message} If delivery is uncertain, check usage before explicitly sending another request.`);
    } finally {
      active.current = false;
      setSending(false);
    }
  }

  return (
    <section aria-label="Request inspector" aria-busy={loading || sending} className="min-w-0 space-y-4 text-text-main">
      <h3 className="text-base font-semibold">Request inspector / replay</h3>
      <p className="text-sm text-text-muted">Sensitive request and response content loads only on demand. Drafts and revealed content stay in this drawer&apos;s memory and clear on close or reload. Credentials remain redacted; replace or remove every redaction placeholder before Send. Never enter provider credentials here.</p>
      {error && <p role="alert" className="rounded-lg border border-red-400 p-3 text-sm text-red-600">{error}</p>}
      {!inspection ? (
        <button type="button" className={buttonClass} onClick={reveal} disabled={loading}>{loading ? "Loading sensitive content…" : "Show sensitive content"}</button>
      ) : (
        <>
          <p className="break-all text-sm">Endpoint: <code>{inspection.endpoint}</code> · Format: <code>{format}</code> · Non-streaming only</p>
          {[...new Set([...(inspection.warnings || []), ...reasons])].map((warning, index) => <p key={index} className="rounded-lg border border-amber-400 p-3 text-sm">{warning}</p>)}
          {!inspection.replayable && <p role="status" className="font-semibold">Read-only: incomplete, truncated, media, or unsupported requests cannot be replayed.</p>}
          <details>
            <summary className="cursor-pointer font-medium">Original client request and recorded responses (read-only)</summary>
            <div className="mt-3 space-y-3">{["request", "response", "providerResponse"].map((key) => <div key={key}><h4 className="mb-1 text-sm font-medium">{key}</h4><JsonView value={inspection.detail?.[key]} /></div>)}</div>
          </details>
          <details>
            <summary className="cursor-pointer font-medium">Provider payload comparison (read-only)</summary>
            <p className="my-2 text-sm text-text-muted">Translated provider payload is for comparison only. Replay uses the client draft, never this payload.</p>
            <h4 className="text-sm font-medium">Original client draft</h4><JsonView value={inspection.draft} />
            <h4 className="mt-2 text-sm font-medium">Recorded provider payload</h4><JsonView value={inspection.detail?.providerRequest} />
          </details>
          {body && <>
            <p className="text-sm text-text-muted">All sections start locked and unchanged. Enable each section before editing or removing it. Disabling edits restores its original value. Tool definitions, calls, and results are text only; manually edit history to add tool results, then explicitly Send again.</p>
            {INSPECTOR_SECTION_NAMES.map((section) => <div key={section} className="space-y-3">
              <SectionEditor section={section} body={body} format={format} enabled={enabled.includes(section)} readOnly={!editable} onToggle={(checked) => toggle(section, checked)} onReplace={(replacement) => updateBody(replaceInspectorSection(body, format, section, replacement))} onError={(message) => setEditorErrors((previous) => ({ ...previous, [section]: message }))} />
              {section === "system" && inspectorSystemPrompts(body).map((prompt, index) => <label key={prompt.path.join(".")} className="block space-y-1 text-sm"><span>Readable system prompt {index + 1}</span><textarea className={inputClass} rows={5} value={prompt.text} readOnly={!editable || !enabled.includes("system")} onChange={(event) => { const next = JSON.parse(JSON.stringify(body)); let node = next; for (const key of prompt.path.slice(0, -1)) node = node[key]; node[prompt.path.at(-1)] = event.target.value; updateBody(next); }} /></label>)}
              {section === "model" && <label className="block space-y-1 text-sm"><span>Approved replay target</span><select className={inputClass} value={targetAllowed ? body.model : ""} disabled={!editable || !enabled.includes("model")} onChange={(event) => updateBody({ ...body, model: event.target.value })}><option value="" disabled>Select an approved target</option>{targets.map((target) => <option key={target.id} value={target.id}>{target.label}</option>)}</select></label>}
              {section === "parameters" && <label className="block space-y-1 text-sm"><span>Output token cap ({capKey}, 1–16384; required)</span><input className={inputClass} type="number" min={1} max={16384} step={1} value={cap ?? ""} disabled={!editable || !enabled.includes("parameters")} onChange={(event) => { const next = { ...body }; if (event.target.value === "") delete next[capKey]; else next[capKey] = Number(event.target.value); updateBody(next); }} /></label>}
            </div>)}
            <label className="block space-y-2 text-sm"><span className="font-semibold">Raw client draft JSON (same source as structured sections)</span><textarea className={`${inputClass} font-mono text-xs`} rows={18} spellCheck={false} value={raw} readOnly={!editable} aria-invalid={!!editorErrors.raw} aria-describedby="inspector-raw-help" onChange={(event) => {
              setRaw(event.target.value);
              try { const next = JSON.parse(event.target.value); assertInspectorRawLocks(inspection.draft, next, format, enabled); setBody(next); setEditorErrors((previous) => ({ ...previous, raw: "" })); }
              catch (err) { setEditorErrors((previous) => ({ ...previous, raw: err.message })); }
            }} /></label>
            <p id="inspector-raw-help" className="text-sm text-text-muted">Raw edits touching locked sections are blocked. Invalid raw text is not applied or sent.</p>
            <div aria-live="polite" className="space-y-1 text-sm text-red-600">{[...invalidEditors, ...(validation?.errors || []), ...(!hasCap ? ["Set an explicit output token cap from 1 to 16384 in Parameters."] : []), ...(!targetAllowed ? ["Select an approved replay target in Model."] : [])].map((message, index) => <p key={index}>{message}</p>)}</div>
            {validation?.warnings?.map((warning, index) => <p key={index} className="text-sm text-amber-700 dark:text-amber-300">{warning}</p>)}
            <section aria-label="Review draft differences" className="space-y-3 rounded-lg border border-black/10 p-3 dark:border-white/10">
              <h4 className="font-semibold">Review changes before every Send</h4>
              <p className="text-sm">{changed.length ? `Changed sections: ${changed.map((section) => labels[section]).join(", ")}` : "No section changes; Send still makes a new, billable request."}</p>
              {changed.map((section) => <details key={section}><summary className="cursor-pointer text-sm font-medium">{labels[section]} difference</summary><h5 className="mt-2 text-sm">Before</h5><JsonView value={readInspectorSection(inspection.draft, format, section)} /><h5 className="mt-2 text-sm">After</h5><JsonView value={readInspectorSection(body, format, section)} /></details>)}
              <details><summary className="cursor-pointer text-sm font-medium">Raw JSON difference (before / after)</summary><h5 className="mt-2 text-sm">Before</h5><JsonView value={inspection.draft} /><h5 className="mt-2 text-sm">After</h5><JsonView value={body} /></details>
            </section>
            <p className="text-sm">Send targets <strong>{body.model || "no model selected"}</strong> using <strong>{format}</strong>, non-streaming, capped at <strong>{cap ?? "unset"}</strong> output tokens. Each send consumes quota and may incur provider charges. No automatic retries or tool execution.</p>
            <button type="button" className={buttonClass} disabled={!canSend} onClick={send}>{sending ? "Sending once…" : "Send — confirm new request"}</button>
          </>}
          {result && <section aria-label="Replay result" aria-live="polite" className="space-y-3 rounded-lg border border-black/10 p-3 dark:border-white/10"><h4 className="font-semibold">Replay result</h4><p className="break-all text-sm">Status: {result.status} · Replay ID: {result.replayId}</p><h5 className="text-sm font-medium">Text / tool calls (never executed)</h5><ReplayResponse response={result.response} /><h5 className="text-sm font-medium">Usage</h5><JsonView value={result.usage} /><p className="text-sm text-text-muted">To continue, manually copy the assistant message and edit tool results in Messages / tool history. Review changes and explicitly Send again. Nothing runs automatically.</p></section>}
        </>
      )}
    </section>
  );
}
