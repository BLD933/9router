"use client";
import { useEffect, useMemo, useState } from "react";
import { Card, Button, Input, Select } from "@/shared/components";
import Drawer from "@/shared/components/Drawer";
import { LineChart, Line, ComposedChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid, ResponsiveContainer, Legend } from "recharts";

const fmt = (v, suffix = "") => v == null ? "—" : `${typeof v === "number" ? Math.round(v * 100) / 100 : v}${suffix}`;
const count = value => value == null ? "—" : value.toLocaleString();
const errorCategories = [
  ["rate_limit", "Rate limit", "#f59e0b"], ["authentication", "Authentication", "#8b5cf6"],
  ["timeout", "Timeout", "#ef4444"], ["cancelled", "Cancelled", "#64748b"],
  ["upstream", "Upstream", "#ec4899"], ["invalid_request", "Invalid request", "#6366f1"],
  ["network", "Network", "#06b6d4"], ["other", "Other", "#78716c"],
];
const categoryName = category => errorCategories.find(([key]) => key === category)?.[1] || category;

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
  return result;
}

const columns = [
  ["providerName", "Provider"], ["model", "Model"], ["requests", "Attempts"], ["successRate", "Success"],
  ["avgTtftMs", "Avg TTFT"], ["avgLatencyMs", "Avg latency"], ["p50LatencyMs", "P50 latency"],
  ["p95LatencyMs", "P95 latency"], ["avgTokPerSec", "tok/s"], ["promptTokens", "Input tokens"], ["completionTokens", "Output tokens"],
];
export default function AnalyticsPage() {
  const [range, setRange] = useState("24h");
  const [filters, setFilters] = useState({ provider: "", model: "", connectionId: "" });
  const [filterDraft, setFilterDraft] = useState(filters);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [settings, setSettings] = useState({ responseCacheEnabled: false, responseCacheTtlSec: 300, rateLimitBudgets: {} });
  const [ttl, setTtl] = useState("300");
  const [limits, setLimits] = useState({ usage: [], cooldowns: [] });
  const [budgetKey, setBudgetKey] = useState("");
  const [budget, setBudget] = useState({ rpm: "", rpd: "", tpm: "" });
  const [probe, setProbe] = useState({ provider: "", model: "", connectionId: "", force: false });
  const [probeResult, setProbeResult] = useState(null);
  const [trace, setTrace] = useState(null);
  const [sort, setSort] = useState({ key: "requests", descending: true });
  const [historyFilters, setHistoryFilters] = useState({ q: "", outcome: "", errorCategory: "" });
  const [historyDraft, setHistoryDraft] = useState(historyFilters);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(25);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ range, page: String(page), limit: String(limit) });
    for (const [key, value] of Object.entries({ ...filters, ...historyFilters })) if (value) query.set(key, value);
    setLoading(true);
    setError("");
    requestJson(`/api/analytics?${query}`, { signal: controller.signal })
      .then(analytics => { if (!controller.signal.aborted) { setData(analytics); setTrace(null); } })
      .catch(cause => { if (!controller.signal.aborted) setError(cause.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [range, filters, historyFilters, page, limit, refresh]);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      requestJson("/api/rate-limits", { signal: controller.signal }),
      requestJson("/api/settings", { signal: controller.signal }),
    ]).then(([rateLimits, config]) => {
      if (!controller.signal.aborted) { setLimits(rateLimits); setSettings(config); setTtl(String(config.responseCacheTtlSec ?? 300)); }
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [refresh]);

  const perform = async (name, action) => {
    setBusy(name); setError("");
    try { await action(); } catch (cause) { setError(cause.message); } finally { setBusy(""); }
  };
  const saveSettings = async patch => {
    const saved = await requestJson("/api/settings", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
    });
    setSettings(saved);
    setTtl(String(saved.responseCacheTtlSec ?? 300));
  };
  const saveBudget = () => perform("budget", async () => {
    const scope = budgetKey.trim();
    if (!scope) throw new Error("Enter a provider or provider/model budget scope.");
    const clean = {};
    for (const key of ["rpm", "rpd", "tpm"]) {
      if (budget[key] === "") continue;
      const value = Number(budget[key]);
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${key.toUpperCase()} must be a nonnegative integer.`);
      clean[key] = value;
    }
    await saveSettings({ rateLimitBudgets: { ...(settings.rateLimitBudgets || {}), [scope]: clean } });
  });
  const resetCooldown = cooldown => perform("reset", async () => {
    await requestJson("/api/rate-limits", {
      method: "DELETE", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: cooldown.provider, model: cooldown.model, connectionId: cooldown.connectionId }),
    });
    setRefresh(value => value + 1);
  });
  const runProbe = () => perform("probe", async () => {
    setProbeResult(null);
    const body = { provider: probe.provider.trim(), model: probe.model.trim(), force: probe.force };
    if (probe.connectionId.trim()) body.connectionId = probe.connectionId.trim();
    setProbeResult(await requestJson("/api/providers/probe", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }));
    setRefresh(value => value + 1);
  });
  const sortedModels = useMemo(() => [...(data?.models || [])].sort((a, b) => {
    const left = a[sort.key], right = b[sort.key];
    if (left == null || right == null) return left == null ? (right == null ? 0 : 1) : -1;
    const result = typeof left === "string" ? left.localeCompare(right) : left - right;
    return sort.descending ? -result : result;
  }), [data, sort]);
  const hourly = useMemo(() => (data?.hourly || []).map(row => ({ ...row, errorPercent: row.errorRate * 100 })), [data]);
  const history = data?.history;
  const recentRequests = history?.requests || data?.traces || [];
  const providerName = provider => data?.providerNames?.[provider] || provider;
  const summary = data?.summary || {};
  const kpis = [["Requests", summary.totalRequests], ["Attempts", summary.totalAttempts],
    ["Success", fmt((summary.successRate ?? 0) * 100, "%")], ["Median TTFT", fmt(summary.medianTtftMs, " ms")],
    ["Avg tok/s", fmt(summary.avgTokPerSec)], ["Cache hits", fmt((summary.cacheHitRate ?? 0) * 100, "%")]];
  const hourLabel = value => new Date(value).toLocaleString([], range === "24h" ? { hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric", hour: "2-digit" });

  return <main className="p-6 space-y-6 overflow-auto h-full">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-semibold">Analytics</h1><p className="text-sm text-text-muted">Requests include cache hits; attempts measure upstream calls. Probes are excluded.</p></div>
      <div className="flex items-center gap-2"><Select aria-label="Analytics range" value={range} onChange={event => { setRange(event.target.value); setPage(1); }} options={[{ value: "24h", label: "Last 24 hours" }, { value: "7d", label: "Last 7 days" }, { value: "30d", label: "Last 30 days" }]} /><Button onClick={() => setRefresh(value => value + 1)} disabled={loading || !!busy}>{loading ? "Loading…" : "Refresh"}</Button></div>
    </header>
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); setFilters(Object.fromEntries(Object.entries(filterDraft).map(([key, value]) => [key, value.trim()]))); setPage(1); }}>
      <label className="text-sm">Provider filter<Select value={filterDraft.provider} onChange={event => setFilterDraft({ ...filterDraft, provider: event.target.value })} options={[{ value: "", label: "All providers" }, ...(data?.providerOptions || []).map(provider => ({ value: provider.id, label: provider.name }))]} /></label>
      <label className="text-sm">Model filter<Input maxLength={200} value={filterDraft.model} placeholder="All models" onChange={event => setFilterDraft({ ...filterDraft, model: event.target.value })} /></label>
      <label className="text-sm">Connection ID filter<Input maxLength={200} value={filterDraft.connectionId} placeholder="All connections" onChange={event => setFilterDraft({ ...filterDraft, connectionId: event.target.value })} /></label>
      <Button type="submit" disabled={loading}>Apply filters</Button>
    </form>
    {error && <div role="alert" className="rounded border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-500">{error}</div>}
    <section aria-label="Request KPIs" className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">{kpis.map(([label, value]) => <Card key={label} className="p-4"><div className="text-xs text-text-muted">{label}</div><div className="text-xl font-semibold mt-1">{value ?? "—"}</div></Card>)}</section>
    <section className="grid lg:grid-cols-2 gap-4">
      <Card className="p-4 min-w-0"><h2 className="font-medium mb-3">Hourly attempts & error rate</h2>{hourly.length ? <ResponsiveContainer width="100%" height={250}><ComposedChart data={hourly}><CartesianGrid strokeDasharray="3 3" opacity={0.2} /><XAxis dataKey="hour" tickFormatter={hourLabel} minTickGap={35} /><YAxis yAxisId="attempts" allowDecimals={false} /><YAxis yAxisId="rate" orientation="right" domain={[0, 100]} unit="%" /><Tooltip labelFormatter={value => new Date(value).toLocaleString()} /><Legend /><Bar yAxisId="attempts" dataKey="requests" name="Attempts" fill="#6366f1" /><Line yAxisId="rate" dataKey="errorPercent" name="Error rate (%)" stroke="#ef4444" dot={false} /></ComposedChart></ResponsiveContainer> : <p className="h-[250px] flex items-center justify-center text-text-muted">No attempts in this range.</p>}</Card>
      <Card className="p-4 min-w-0"><h2 className="font-medium mb-3">TTFT & total latency</h2>{hourly.length ? <ResponsiveContainer width="100%" height={250}><LineChart data={hourly}><CartesianGrid strokeDasharray="3 3" opacity={0.2} /><XAxis dataKey="hour" tickFormatter={hourLabel} minTickGap={35} /><YAxis unit=" ms" width={70} /><Tooltip labelFormatter={value => new Date(value).toLocaleString()} /><Legend /><Line dataKey="avgTtftMs" name="TTFT ms" stroke="#f59e0b" dot={false} connectNulls={false} /><Line dataKey="avgLatencyMs" name="Total ms" stroke="#10b981" dot={false} /></LineChart></ResponsiveContainer> : <p className="h-[250px] flex items-center justify-center text-text-muted">No latency samples.</p>}</Card>
    </section>
    <section className="grid lg:grid-cols-2 gap-4" aria-label="Token and error trends">
      <Card className="p-4 min-w-0">
        <h2 className="font-medium">Token trends</h2>
        <p className="text-xs text-text-muted mt-1 mb-4">Input {count(summary.promptTokens)} · Output {count(summary.completionTokens)} · Total {count(summary.totalTokens)}. Recorded upstream usage, including failed attempts; cache hits and probes excluded.</p>
        {hourly.length ? <ResponsiveContainer width="100%" height={250}><ComposedChart data={hourly}><CartesianGrid strokeDasharray="3 3" opacity={0.2} /><XAxis dataKey="hour" tickFormatter={hourLabel} minTickGap={35} /><YAxis allowDecimals={false} tickFormatter={value => value.toLocaleString()} width={75} /><Tooltip labelFormatter={value => new Date(value).toLocaleString()} /><Legend /><Bar dataKey="promptTokens" name="Input tokens" stackId="tokens" fill="#6366f1" /><Bar dataKey="completionTokens" name="Output tokens" stackId="tokens" fill="#10b981" /></ComposedChart></ResponsiveContainer> : <p className="h-[250px] flex items-center justify-center text-text-muted">No recorded tokens.</p>}
      </Card>
      <Card className="p-4 min-w-0">
        <h2 className="font-medium">Categorized errors</h2>
        <p className="text-xs text-text-muted mt-1 mb-4">{count(data?.errors?.total ?? 0)} failed upstream attempts, including recovered failovers. Category inferred from HTTP status and error text.</p>
        {(data?.errors?.total ?? 0) > 0 ? <ResponsiveContainer width="100%" height={250}><ComposedChart data={data.errors.hourly}><CartesianGrid strokeDasharray="3 3" opacity={0.2} /><XAxis dataKey="hour" tickFormatter={hourLabel} minTickGap={35} /><YAxis allowDecimals={false} /><Tooltip labelFormatter={value => new Date(value).toLocaleString()} /><Legend />{errorCategories.filter(([key]) => data.errors.categories.some(row => row.category === key && row.count)).map(([key, name, color]) => <Bar key={key} dataKey={key} name={name} stackId="errors" fill={color} />)}</ComposedChart></ResponsiveContainer> : <p className="h-[250px] flex items-center justify-center text-text-muted">No failed attempts.</p>}
        <div className="flex flex-wrap gap-2 mt-3">{(data?.errors?.categories || []).filter(row => row.count).map(row => <button key={row.category} className="text-xs rounded border border-border-subtle px-2 py-1" onClick={() => { const next = { ...historyFilters, errorCategory: row.category }; setHistoryFilters(next); setHistoryDraft(next); setPage(1); }}>{categoryName(row.category)}: {count(row.count)}</button>)}</div>
      </Card>
    </section>
    <section className="grid xl:grid-cols-2 gap-4" aria-label="Provider and connection breakdowns">
      {[["providers", "Providers"], ["connections", "Connections"]].map(([key, title]) => <Card key={key} className="p-4 min-w-0">
        <h2 className="font-medium mb-1">{title}</h2><p className="text-xs text-text-muted mb-3">Upstream attempt metrics. Requests can appear in more than one row after failover.</p>
        <div className="overflow-auto max-h-80"><table className="w-full text-sm"><thead><tr>{["Provider", ...(key === "connections" ? ["Connection ID"] : []), "Attempts", "Success", "Input", "Output", "Avg latency"].map(label => <th key={label} className="p-2 text-left whitespace-nowrap">{label}</th>)}</tr></thead><tbody>
          {(data?.breakdowns?.[key] || []).map(row => <tr key={`${row.provider}/${row.connectionId || ""}`} className="border-t border-border-subtle"><td className="p-2" title={row.provider}>{row.providerName || row.provider}</td>{key === "connections" && <td className="p-2 font-mono text-xs break-all">{row.connectionId || "No connection ID"}</td>}<td className="p-2">{count(row.attempts)}</td><td className="p-2 whitespace-nowrap">{fmt(row.successRate * 100, "%")}</td><td className="p-2">{count(row.promptTokens)}</td><td className="p-2">{count(row.completionTokens)}</td><td className="p-2 whitespace-nowrap">{fmt(row.avgLatencyMs, " ms")}</td></tr>)}
          {!data?.breakdowns?.[key]?.length && <tr><td colSpan={key === "connections" ? 7 : 6} className="p-6 text-center text-text-muted">No upstream attempts match these filters.</td></tr>}
        </tbody></table></div>
      </Card>)}
    </section>
    <Card className="p-4"><h2 className="font-medium mb-1">Models</h2><p className="text-xs text-text-muted mb-3">Latency, reliability and recorded tokens per provider/model. Success is measured per attempt.</p><div className="overflow-auto max-h-[480px]"><table className="w-full text-sm"><thead><tr>{columns.map(([key, label]) => <th key={key} className="text-left p-2 whitespace-nowrap" aria-sort={sort.key === key ? (sort.descending ? "descending" : "ascending") : "none"}><button onClick={() => setSort({ key, descending: sort.key === key ? !sort.descending : !["providerName", "model"].includes(key) })}>{label} {sort.key === key ? (sort.descending ? "↓" : "↑") : ""}</button></th>)}<th className="text-left p-2">Cooldown</th></tr></thead><tbody>{sortedModels.map(model => <tr key={`${model.provider}/${model.model}`} className="border-t border-border-subtle">
      <td className="p-2" title={model.provider}>{model.providerName || model.provider}</td><td className="p-2 font-mono text-xs">{model.model}</td><td className="p-2">{count(model.requests)}</td><td className="p-2">{fmt(model.successRate * 100, "%")}</td>{["avgTtftMs", "avgLatencyMs", "p50LatencyMs", "p95LatencyMs"].map(key => <td key={key} className="p-2 whitespace-nowrap">{fmt(model[key], " ms")}</td>)}<td className="p-2">{fmt(model.avgTokPerSec)}</td><td className="p-2">{count(model.promptTokens)}</td><td className="p-2">{count(model.completionTokens)}</td><td className="p-2 whitespace-nowrap">{model.cooldownUntilMs > Date.now() ? new Date(model.cooldownUntilMs).toLocaleString() : "—"}</td>
    </tr>)}{!sortedModels.length && <tr><td colSpan={12} className="p-6 text-center text-text-muted">No upstream attempts match these filters.</td></tr>}</tbody></table></div></Card>
    <Card className="p-4 space-y-4">
      <div><h2 className="font-medium">Recent request history</h2><p className="text-xs text-text-muted mt-1">Search request ID, provider name/ID, model, connection ID or error text. Outcome is final; category matches any failed attempt. Search filters history only. Retained for 30 days.</p></div>
      <form className="flex flex-wrap items-end gap-3" onSubmit={event => { event.preventDefault(); setHistoryFilters({ ...historyDraft, q: historyDraft.q.trim() }); setPage(1); }}>
        <label className="text-sm flex-1 min-w-48">Search<Input maxLength={200} value={historyDraft.q} placeholder="Request, provider, model or error" onChange={event => setHistoryDraft({ ...historyDraft, q: event.target.value })} /></label>
        <label className="text-sm">Final outcome<Select value={historyDraft.outcome} onChange={event => setHistoryDraft({ ...historyDraft, outcome: event.target.value })} options={[{ value: "", label: "All outcomes" }, { value: "success", label: "Success" }, { value: "error", label: "Error" }, { value: "cache_hit", label: "Cache hit" }]} /></label>
        <label className="text-sm">Attempt error category<Select value={historyDraft.errorCategory} onChange={event => setHistoryDraft({ ...historyDraft, errorCategory: event.target.value })} options={[{ value: "", label: "All categories" }, ...errorCategories.map(([value, label]) => ({ value, label }))]} /></label>
        <Button type="submit" disabled={loading}>Search history</Button><Button type="button" variant="secondary" disabled={loading} onClick={() => { const empty = { q: "", outcome: "", errorCategory: "" }; setHistoryDraft(empty); setHistoryFilters(empty); setPage(1); }}>Clear</Button>
      </form>
      <div className="overflow-auto"><table className="w-full text-sm"><thead><tr>{["Request / time", "Final provider / model", "Outcome", "Attempts / failovers", "Tokens in / out", "Attempt time", "Details"].map(label => <th key={label} className="text-left p-2 whitespace-nowrap">{label}</th>)}</tr></thead><tbody>
        {recentRequests.map(item => <tr key={item.requestId} className="border-t border-border-subtle"><td className="p-2"><span className="font-mono text-xs break-all">{item.requestId}</span><span className="block text-xs text-text-muted mt-1 whitespace-nowrap">{new Date(item.timestamp).toLocaleString()}</span></td><td className="p-2"><span title={item.provider}>{item.providerName || providerName(item.provider)}</span><span className="block text-xs font-mono break-all">{item.model}</span></td><td className="p-2 whitespace-nowrap">{item.outcome === "cache_hit" ? "Cache hit" : item.outcome}{item.failedAttempts > 0 && item.outcome === "success" && <span className="block text-xs text-text-muted">Recovered after {item.failedAttempts} errors</span>}</td><td className="p-2">{item.attemptCount ?? item.attempts.length} / {item.failoverCount ?? 0}</td><td className="p-2 whitespace-nowrap">{count(item.promptTokens)} / {count(item.completionTokens)}</td><td className="p-2 whitespace-nowrap">{fmt(item.durationMs, " ms")}</td><td className="p-2"><button className="text-primary whitespace-nowrap" onClick={() => setTrace(item)} aria-label={`View ordered attempts for request ${item.requestId}`}>View trace</button></td></tr>)}
        {!recentRequests.length && <tr><td colSpan={7} className="p-6 text-center text-text-muted">No requests match these filters.</td></tr>}
      </tbody></table></div>
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm"><div aria-live="polite"><p>{count(history?.total ?? recentRequests.length)} requests · Page {page} of {Math.max(1, Math.min(history?.maxPage ?? 1000, history?.totalPages ?? 1))}.</p><p className="text-xs text-text-muted">Attempt time sums upstream durations, not end-to-end wall time.{history?.totalPages > (history?.maxPage ?? 1000) && " First 1,000 pages available; narrow filters to reach older requests."}</p></div><div className="flex items-center gap-2"><Select aria-label="Requests per page" value={String(limit)} onChange={event => { setLimit(Number(event.target.value)); setPage(1); }} options={[25, 50, 100].map(value => ({ value: String(value), label: `${value} per page` }))} /><Button variant="secondary" disabled={loading || page <= 1} onClick={() => setPage(value => value - 1)}>Previous</Button><Button variant="secondary" disabled={loading || page >= Math.min(history?.maxPage ?? 1000, history?.totalPages ?? 1)} onClick={() => setPage(value => value + 1)}>Next</Button></div></div>
    </Card>
    <header className="pt-4 border-t border-border-subtle"><h2 className="text-xl font-semibold">Operational controls</h2><p className="text-sm text-text-muted">Cache, budgets, manual probes and cooldown resets.</p></header>
    <section className="grid xl:grid-cols-3 gap-4">
      <Card className="p-4 space-y-3"><h2 className="font-medium">Response cache</h2><p className="text-xs text-text-muted">Off by default. Explicit non-streaming JSON only. Response bodies are stored locally.</p><label className="flex gap-2 items-center text-sm"><input type="checkbox" checked={!!settings.responseCacheEnabled} disabled={!!busy || loading} onChange={event => { const enabled = event.target.checked; perform("cache", () => saveSettings({ responseCacheEnabled: enabled })); }} /> Enable cache</label><label className="block text-sm">TTL seconds<Input type="number" min="1" max="86400" value={ttl} onChange={event => setTtl(event.target.value)} /></label><Button disabled={!!busy || loading} onClick={() => perform("cache", () => saveSettings({ responseCacheTtlSec: Number(ttl) }))}>Save TTL</Button><p className="text-xs text-text-muted">X-9R-Cache: false always bypasses. Streaming is never cached.</p></Card>
      <Card className="p-4 space-y-3"><h2 className="font-medium">Rate-limit budgets</h2><p className="text-xs text-text-muted">Provider-wide totals plus per-model/account caps. Empty or 0 means unlimited.</p><label className="block text-sm">Budget scope<Input placeholder="provider or provider/model" value={budgetKey} onChange={event => setBudgetKey(event.target.value)} /></label><div className="grid grid-cols-3 gap-2">{["rpm", "rpd", "tpm"].map(key => <label key={key} className="text-xs">{key.toUpperCase()}<Input type="number" min="0" value={budget[key]} onChange={event => setBudget({ ...budget, [key]: event.target.value })} /></label>)}</div><Button disabled={!!busy || loading} onClick={saveBudget}>Save budget</Button><ul className="space-y-2">{Object.entries(settings.rateLimitBudgets || {}).map(([scope, cap]) => <li key={scope} className="text-xs flex flex-wrap items-center justify-between gap-2"><button className="text-left" onClick={() => { setBudgetKey(scope); setBudget(Object.fromEntries(["rpm", "rpd", "tpm"].map(key => [key, cap[key] ?? ""]))); }}><span className="font-mono">{scope}</span><span className="block text-text-muted">RPM {cap.rpm || "∞"} · RPD {cap.rpd || "∞"} · TPM {cap.tpm || "∞"}</span></button><button className="text-primary" disabled={!!busy} onClick={() => perform("budget", async () => { const next = { ...settings.rateLimitBudgets }; delete next[scope]; await saveSettings({ rateLimitBudgets: next }); })}>Remove</button></li>)}</ul></Card>
      <Card className="p-4 space-y-3"><h2 className="font-medium">On-demand probe</h2><p className="text-xs text-text-muted">Uses saved credentials; paid/premier/Theos models are skipped by default. No scheduler.</p>{[["provider", "Provider"], ["model", "Model"], ["connectionId", "Connection ID (optional)"]].map(([key, label]) => <label key={key} className="block text-sm">{label}<Input value={probe[key]} onChange={event => setProbe({ ...probe, [key]: event.target.value })} /></label>)}<label className="flex gap-2 text-sm"><input type="checkbox" checked={probe.force} onChange={event => setProbe({ ...probe, force: event.target.checked })} /> Force paid/Theos probe (may incur charges)</label><Button onClick={runProbe} disabled={!!busy || !probe.provider.trim() || !probe.model.trim()}>{busy === "probe" ? "Probing…" : "Probe"}</Button>{probeResult && <pre className="text-xs overflow-auto whitespace-pre-wrap break-words" role="status">{JSON.stringify(probeResult, null, 2)}</pre>}</Card>
    </section>
    <Card className="p-4"><h2 className="font-medium mb-3">Usage & cooldowns</h2><div className="overflow-auto"><table className="w-full text-sm"><thead><tr>{["Provider / model", "Connection", "RPM", "RPD", "TPM"].map(label => <th key={label} className="text-left p-2">{label}</th>)}</tr></thead><tbody>{(limits.usage || []).map(row => <tr key={`${row.provider}/${row.model}/${row.connectionId}`} className="border-t border-border-subtle"><td className="p-2" title={row.provider}>{providerName(row.provider)}/{row.model}</td><td className="p-2 font-mono text-xs">{row.connectionId || "*"}</td><td className="p-2">{row.rpm}</td><td className="p-2">{row.rpd}</td><td className="p-2">{row.tpm}</td></tr>)}{!limits.usage?.length && <tr><td colSpan={5} className="p-3 text-text-muted">No budget usage in the last 24 hours.</td></tr>}</tbody></table></div><h3 className="text-sm font-medium mt-4">Active cooldowns</h3>{(limits.cooldowns || []).map(cooldown => <div key={`${cooldown.provider}/${cooldown.model}/${cooldown.connectionId}`} className="text-sm flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle py-2"><div title={cooldown.provider}>{providerName(cooldown.provider)}/{cooldown.model || "*"}<span className="block text-xs text-text-muted">{cooldown.connectionId || "All connections"} · until {new Date(cooldown.expiresAtMs).toLocaleString()} · {cooldown.source}</span></div><Button disabled={!!busy} onClick={() => resetCooldown(cooldown)}>Reset cooldown</Button></div>)}{!limits.cooldowns?.length && <p className="text-sm text-text-muted mt-2">No active cooldowns.</p>}</Card>
    <Drawer isOpen={!!trace} onClose={() => setTrace(null)} title="Ordered attempt trace" width="xl" className="max-w-full"><div role="dialog" aria-modal="true" aria-label="Ordered attempt trace">{trace && <>
      <p className="text-xs font-mono break-all">{trace.requestId}</p><p className="text-sm text-text-muted mt-2">{trace.attempts.length} recorded attempts · {trace.failoverCount ?? 0} failovers · Final outcome: {trace.outcome || "—"}. Order uses attempt ordinal, then recording ID.</p>
      <ol className="mt-4 space-y-4">{trace.attempts.map((attempt, index) => <li key={attempt.id} className="border-t border-border-subtle pt-4">
        <h3 className="font-medium">{index + 1}. {attempt.providerName || providerName(attempt.provider)} / {attempt.model}</h3>
        <p className="text-sm mt-1">{attempt.outcome} · HTTP {attempt.status} · TTFT {fmt(attempt.ttftMs, " ms")} · Total {fmt(attempt.durationMs, " ms")}{attempt.errorCategory && ` · ${categoryName(attempt.errorCategory)}`}</p>
        <dl className="text-xs text-text-muted mt-2 space-y-1 break-all"><div><dt className="inline">Provider ID: </dt><dd className="inline font-mono">{attempt.provider}</dd></div><div><dt className="inline">Connection ID: </dt><dd className="inline font-mono">{attempt.connectionId || "Not recorded"}</dd></div><div><dt className="inline">Recorded order: </dt><dd className="inline">#{attempt.ordinal} · {attempt.kind} · {new Date(attempt.timestamp).toLocaleString()}</dd></div><div><dt className="inline">Tokens: </dt><dd className="inline">{count(attempt.promptTokens)} input / {count(attempt.completionTokens)} output</dd></div></dl>
        {attempt.errorSummary && <p className="text-sm text-red-500 mt-2 whitespace-pre-wrap break-words">{attempt.errorSummary}</p>}
        {index < trace.attempts.length - 1 && <p className="text-xs text-text-muted mt-3">{attempt.outcome === "success" || attempt.outcome === "cache_hit" ? "Next recorded attempt follows." : "Failed attempt; routing continued to next recorded attempt."}</p>}
      </li>)}</ol>
    </>}</div></Drawer>
  </main>;
}
