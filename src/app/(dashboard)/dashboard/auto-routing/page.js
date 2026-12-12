"use client";

import { useEffect, useState } from "react";
import { DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Button, Card, Toggle } from "@/shared/components";

const STRATEGIES = [
  ["balanced", "Balanced", "Balance recent first-token latency and success rate."],
  ["fastest", "Fastest", "Prefer the lowest recent time to first token."],
  ["reliable", "Most reliable", "Prefer the highest recent success rate."],
  ["priority", "Manual priority", "Use the endpoint order below."],
];
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const orderOf = (eligible) => Object.keys(eligible).sort((a, b) => eligible[a] - eligible[b] || a.localeCompare(b));
const asPriorities = (ids) => Object.fromEntries(ids.map((id, index) => [id, index]));
const routingSettings = (data) => ({
  autoRoutingEnabled: data.autoRoutingEnabled !== false,
  autoRoutingStrategy: data.autoRoutingStrategy || "balanced",
  autoRoutingEligible: data.autoRoutingEligible || {},
});
const configKey = (config) => JSON.stringify([config.autoRoutingEnabled, config.autoRoutingStrategy, orderOf(config.autoRoutingEligible)]);
const percent = (value) => Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "Unknown";

function ApprovedEndpoint({ id, index, count, candidate, saving, onMove, onRemove }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id, disabled: saving });
  const label = candidate ? `${candidate.providerName} · ${candidate.name}` : "Unavailable endpoint";
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.5 : 1 }} className="relative flex flex-wrap items-center justify-between gap-3 bg-surface py-3">
      <div className="flex min-w-0 items-center gap-3">
        <button ref={setActivatorNodeRef} type="button" {...attributes} {...listeners} disabled={saving} aria-label={`Reorder ${label}`} className="touch-none cursor-grab rounded p-2 text-text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary active:cursor-grabbing"><span aria-hidden="true" className="material-symbols-outlined">drag_indicator</span></button>
        <div className="min-w-0"><p className="text-sm font-medium">{index + 1}. {label}</p><details className="text-xs text-text-muted"><summary className="cursor-pointer">Endpoint ID</summary><code className="break-all">{id}</code></details>{!candidate && <p className="text-xs text-amber-600">Not currently supported or active; never selected.</p>}</div>
      </div>
      <div className="flex gap-2">
        <Button variant="ghost" size="sm" disabled={saving || index === 0} onClick={() => onMove(id, -1)} aria-label={`Move ${label} up`}>Up</Button>
        <Button variant="ghost" size="sm" disabled={saving || index === count - 1} onClick={() => onMove(id, 1)} aria-label={`Move ${label} down`}>Down</Button>
        <Button variant="ghost" size="sm" disabled={saving} onClick={() => onRemove(id)} aria-label={`Remove ${label}`}>Remove</Button>
      </div>
    </li>
  );
}

async function requestSettings(options) {
  const response = await fetch("/api/settings?autoRoutingCandidates=1", options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Unable to load auto-routing settings");
  return data;
}

export default function AutoRoutingPage() {
  const [settings, setSettings] = useState(null);
  const [candidates, setCandidates] = useState([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [ranking, setRanking] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const applyRanking = (data) => {
    setCandidates(data.autoRoutingCandidates || []);
    setRanking({ ...data.autoRoutingRanking, config: routingSettings(data), at: data.autoRoutingRankedAt });
  };

  useEffect(() => {
    const controller = new AbortController();
    requestSettings({ signal: controller.signal }).then((data) => {
      setSettings(routingSettings(data));
      applyRanking(data);
    }).catch((cause) => {
      if (cause.name !== "AbortError") setError(cause.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, []);

  const change = (patch) => {
    setSettings((current) => ({ ...current, ...patch }));
    setSaved(false);
    setError("");
  };
  const toggleEndpoint = (id) => {
    const ordered = orderOf(settings.autoRoutingEligible);
    change({ autoRoutingEligible: asPriorities(has(settings.autoRoutingEligible, id)
      ? ordered.filter((entry) => entry !== id) : [...ordered, id]) });
  };
  const moveEndpoint = (id, direction) => {
    const ordered = orderOf(settings.autoRoutingEligible);
    const from = ordered.indexOf(id);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= ordered.length) return;
    [ordered[from], ordered[to]] = [ordered[to], ordered[from]];
    change({ autoRoutingEligible: asPriorities(ordered) });
  };
  const dragEnd = ({ active, over }) => {
    if (saving || !over || active.id === over.id) return;
    const ids = orderOf(settings.autoRoutingEligible);
    const from = ids.indexOf(active.id);
    const to = ids.indexOf(over.id);
    if (from >= 0 && to >= 0) change({ autoRoutingEligible: asPriorities(arrayMove(ids, from, to)) });
  };
  const refreshRanking = async () => {
    setRefreshing(true);
    setError("");
    try {
      applyRanking(await requestSettings());
    } catch (cause) {
      setError(cause.message);
    } finally {
      setRefreshing(false);
    }
  };
  const save = async () => {
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const data = await requestSettings({
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(settings),
      });
      setSettings(routingSettings(data));
      setSaved(true);
      await refreshRanking();
    } catch (cause) {
      setError(cause.message);
    } finally {
      setSaving(false);
    }
  };

  const eligible = settings?.autoRoutingEligible || {};
  const ordered = orderOf(eligible);
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const filtered = candidates.filter((candidate) => `${candidate.providerName} ${candidate.name} ${candidate.id}`.toLowerCase().includes(query.toLowerCase()));
  const activeCount = ordered.filter((id) => byId.has(id)).length;
  const rankingMatches = ranking && settings && configKey(ranking.config) === configKey(settings);
  const endpointLabel = (id) => {
    const candidate = byId.get(id);
    return candidate ? `${candidate.providerName} · ${candidate.name}` : "Unavailable endpoint";
  };
  const dragAccessibility = {
    screenReaderInstructions: { draggable: "Press Space to pick up endpoint. Use arrow keys to move, Space to drop, or Escape to cancel." },
    announcements: {
      onDragStart: ({ active }) => `Picked up ${endpointLabel(active.id)}.`,
      onDragOver: ({ active, over }) => over ? `${endpointLabel(active.id)} at position ${ordered.indexOf(over.id) + 1} of ${ordered.length}.` : "Outside reorder list.",
      onDragEnd: ({ active, over }) => over ? `${endpointLabel(active.id)} dropped at position ${ordered.indexOf(over.id) + 1}. Save changes to apply.` : "Reorder cancelled.",
      onDragCancel: () => "Reorder cancelled.",
    },
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Auto Routing</h1>
          <p className="mt-1 text-sm text-text-muted">Opt in per request with <code>model: &quot;auto&quot;</code>. Named models and combos are unchanged.</p>
        </div>
        <Button onClick={save} disabled={loading || saving || refreshing || !settings}>{saving ? "Saving…" : "Save changes"}</Button>
      </div>
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {saved && <p role="status" className="text-sm text-green-600">Auto-routing settings saved.</p>}
      {loading ? <p className="text-sm text-text-muted">Loading auto-routing settings…</p> : !settings ? (
        <p className="text-sm text-text-muted">Reload this page to try loading settings again.</p>
      ) : <>
        <Card className="space-y-4 p-5">
          <div className="flex items-center justify-between gap-4">
            <div><h2 className="font-semibold">Explicit auto requests</h2><p className="text-sm text-text-muted">Only approved free text endpoints can be selected. No endpoint is approved by default.</p></div>
            <Toggle checked={settings.autoRoutingEnabled} onChange={(checked) => change({ autoRoutingEnabled: checked })} disabled={saving} label="Enabled" />
          </div>
          <label className="block text-sm font-medium">Default strategy
            <select value={settings.autoRoutingStrategy} onChange={(event) => change({ autoRoutingStrategy: event.target.value })} disabled={saving} className="mt-1 block w-full rounded-lg border border-border bg-surface-2 p-2 text-sm">
              {STRATEGIES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <p className="text-sm text-text-muted">{STRATEGIES.find(([value]) => value === settings.autoRoutingStrategy)?.[2]} Available quota is preferred; equal scores use manual order. Unknown metrics receive a neutral score.</p>
          <p className="text-sm text-text-muted"><code>auto:fast</code> forces Fastest; <code>auto:reliable</code> forces Most reliable. Any approved model may be substituted. Images, audio, video, files, tools and structured output are not supported. Fallback stops once a response stream is committed. Auto requests bypass the response cache so permission and eligibility changes apply immediately.</p>
        </Card>
        <Card className="space-y-4 p-5">
          <h2 className="font-semibold">Approved endpoints &amp; manual priority</h2>
          <p className="text-sm text-text-muted">{activeCount} currently available of {ordered.length} approved. Account selection uses each provider’s existing configuration.</p>
          <p className="text-sm text-text-muted">Drag handles to reorder, or focus a handle and press Space, arrow keys, then Space to drop. Escape cancels. Up/Down buttons also work. Save to apply changes.</p>
          {!activeCount && <p className="text-sm text-amber-600">Auto requests will return a clear no-candidate error until at least one available endpoint is approved.</p>}
          {!ordered.length ? <p className="text-sm text-text-muted">Approve an endpoint below to add it to the fallback order.</p> : (
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={dragEnd} accessibility={dragAccessibility}>
              <SortableContext items={ordered} strategy={verticalListSortingStrategy}>
                <ol className="divide-y divide-border">
                  {ordered.map((id, index) => <ApprovedEndpoint key={id} id={id} index={index} count={ordered.length} candidate={byId.get(id)} saving={saving} onMove={moveEndpoint} onRemove={toggleEndpoint} />)}
                </ol>
              </SortableContext>
            </DndContext>
          )}
        </Card>
        <Card className="space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="font-semibold">Live ranking · saved configuration</h2><Button variant="ghost" size="sm" disabled={saving || refreshing} onClick={refreshRanking}>{refreshing ? "Refreshing…" : "Refresh ranking"}</Button></div>
          <p className="text-sm text-text-muted">Uses stored traffic metrics and quota state only; no provider requests or probes. Lower scores rank first. Latency means time to first token. Unknown metrics are not measured zeros.</p>
          {ranking && <p className="text-sm text-text-muted">Saved strategy: {STRATEGIES.find(([value]) => value === ranking.config.autoRoutingStrategy)?.[1]}. {ranking.config.autoRoutingEnabled ? "Auto requests enabled." : "Auto requests disabled; ranking shown for reference."} {ranking.at && `Snapshot: ${new Date(ranking.at).toLocaleString()}.`}</p>}
          {ranking && !rankingMatches && <p role="status" className="text-sm text-amber-600">Draft differs from this saved snapshot. Unsaved approvals, order and strategy are not reflected here. Save changes to refresh their ranking.</p>}
          {!ranking ? <p className="text-sm text-text-muted">Ranking unavailable. Refresh to retry.</p> : !ranking.details?.length ? <p className="text-sm text-text-muted">No available approved endpoints in saved configuration. Nothing ranked.</p> : (
            <div className="overflow-x-auto"><table className="w-full text-left text-sm">
              <caption className="sr-only">Available approved endpoints ranked using saved settings</caption>
              <thead><tr className="border-b border-border">{["Rank", "Endpoint", "Score ↓", "Latency (TTFT)", "Success", "Quota headroom", "Cooldown / budget wait"].map((label) => <th key={label} scope="col" className="whitespace-nowrap px-3 py-2 font-medium">{label}</th>)}</tr></thead>
              <tbody>{ranking.details.map((row) => {
                const candidate = byId.get(row.id);
                return <tr key={row.id} className="border-b border-border">
                  <td className="px-3 py-2">{row.rank ?? "Excluded"}</td>
                  <th scope="row" className="px-3 py-2 font-normal"><span className="font-medium">{candidate ? `${candidate.providerName} · ${candidate.name}` : "Unavailable endpoint"}</span><details className="text-xs text-text-muted"><summary className="cursor-pointer">Endpoint ID</summary><code className="break-all">{row.id}</code></details></th>
                  <td className="px-3 py-2">{Number.isFinite(row.score) ? row.score.toFixed(3) : "Unknown"}</td>
                  <td className="whitespace-nowrap px-3 py-2">{Number.isFinite(row.ttftMs) ? `${Math.round(row.ttftMs)} ms` : "Unknown"}</td>
                  <td className="px-3 py-2">{percent(row.successRate)}</td>
                  <td className="px-3 py-2">{percent(row.headroom)}</td>
                  <td className="whitespace-nowrap px-3 py-2">{row.limited ? (Number.isFinite(row.retryAfterMs) && row.retryAfterMs > 0 ? `Limited · ${Math.ceil(row.retryAfterMs / 1000)} s` : "Limited · unknown wait") : "Ready"}</td>
                </tr>;
              })}</tbody>
            </table></div>
          )}
          <p className="text-xs text-text-muted">Unavailable approvals are omitted. Limited endpoints are excluded from dispatch. Snapshot values may change before the next request.</p>
        </Card>
        <Card className="space-y-4 p-5">
          <h2 className="font-semibold">Supported free endpoints</h2>
          <p className="text-sm text-text-muted">Only catalogued chat models on registered free provider lanes are listed; paid, free-tier-only, hidden and unknown endpoints are excluded. Enabling a checkbox is your explicit approval that the endpoint is verified free for your account. Recheck provider terms before approving.</p>
          <label className="block text-sm font-medium">Search endpoints<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Provider, model or endpoint ID" className="mt-1 block w-full rounded-lg border border-border bg-surface-2 p-2 text-sm" /></label>
          {!filtered.length ? <p className="text-sm text-text-muted">No matching supported free endpoints. Connect an account on the Providers page if needed; public no-auth free lanes require no account.</p> : (
            <div className="divide-y divide-border">
              {filtered.map((candidate) => <label key={candidate.id} className="flex items-start gap-3 py-3">
                <input type="checkbox" checked={has(eligible, candidate.id)} onChange={() => toggleEndpoint(candidate.id)} disabled={saving} className="mt-1" />
                <span className="min-w-0"><span className="block text-sm font-medium">{candidate.providerName} · {candidate.name}</span><span className="block break-all text-xs text-text-muted">Endpoint ID: {candidate.id}</span><span className="block text-xs text-text-muted">Approve as verified free</span></span>
              </label>)}
            </div>
          )}
        </Card>
      </>}
    </div>
  );
}
