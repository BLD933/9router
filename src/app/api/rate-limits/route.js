import { NextResponse } from "next/server";
import { getRateLimits, clearCooldown } from "@/lib/db/repos/rateLimitRepo.js";
import { getProviderConnections, updateProviderConnection } from "@/lib/db/repos/connectionsRepo.js";
import { getSettings } from "@/lib/localDb";
export const dynamic = "force-dynamic";
const text = (v, name, optional = true) => {
  if (v === undefined && optional) return undefined;
  if (typeof v !== "string" || v.length > 200) throw new Error(`${name} must be a string`);
  return v;
};
async function budgets() { return (await getSettings())?.rateLimitBudgets || {}; }
export async function GET(request) {
  try {
    const u = new URL(request.url);
    const provider = text(u.searchParams.get("provider") ?? undefined, "provider");
    const model = text(u.searchParams.get("model") ?? undefined, "model");
    const connectionId = text(u.searchParams.get("connectionId") ?? undefined, "connectionId");
    return NextResponse.json(await getRateLimits({ provider, model, connectionId, budgets: await budgets() }), { headers: { "Cache-Control": "no-store" } });
  } catch (e) { return NextResponse.json({ error: e.message || "Invalid request" }, { status: 400 }); }
}
export async function DELETE(request) {
  let validated = false;
  try {
    const u = new URL(request.url);
    let body = {};
    if ((request.headers.get("content-type") || "").includes("json")) body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "JSON object required" }, { status: 400 });
    const filter = name => Object.prototype.hasOwnProperty.call(body, name) ? body[name] : u.searchParams.get(name) ?? undefined;
    const provider = filter("provider");
    const model = filter("model");
    const connectionId = filter("connectionId");
    if (provider !== undefined) text(provider, "provider");
    if (model !== undefined) text(model, "model");
    if (connectionId !== undefined) text(connectionId, "connectionId");
    validated = true;
    await clearCooldown({ provider, model, connectionId });
    // Existing locks are connection fields stored in providerConnections.data.
    const connections = await getProviderConnections(provider === undefined ? {} : { provider });
    for (const connection of connections) {
      if (connectionId !== undefined && connection.id !== connectionId) continue;
      const patch = {};
      if (model === undefined || model === "") patch.rateLimitedUntil = null;
      const target = model === "" ? "modelLock___all" : `modelLock_${model}`;
      for (const key of Object.keys(connection)) {
        if (key.startsWith("modelLock_") && (model === undefined || key === target)) patch[key] = null;
      }
      const remainingLock = Object.keys(connection).some(key => key.startsWith("modelLock_") &&
        !Object.prototype.hasOwnProperty.call(patch, key) && new Date(connection[key]).getTime() > Date.now());
      const remainingGlobal = !Object.prototype.hasOwnProperty.call(patch, "rateLimitedUntil") &&
        new Date(connection.rateLimitedUntil).getTime() > Date.now();
      if (!remainingLock && !remainingGlobal) Object.assign(patch, {
        testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0,
      });
      if (Object.keys(patch).length) await updateProviderConnection(connection.id, patch);
    }
    return NextResponse.json({ ok: true });
  } catch (e) { return NextResponse.json({ error: e.message || "Cooldown reset failed" }, { status: validated ? 500 : 400 }); }
}
