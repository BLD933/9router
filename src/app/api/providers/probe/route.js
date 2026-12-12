import { NextResponse } from "next/server";
import { probeProviderModel } from "@/lib/services/probeService.js";
export const dynamic = "force-dynamic";
export async function POST(request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "JSON object required" }, { status: 400 });
    for (const field of ["provider", "model"]) if (typeof body[field] !== "string" || !body[field].trim() || body[field].length > 200) return NextResponse.json({ error: `${field} is required` }, { status: 400 });
    if (body.connectionId !== undefined && (typeof body.connectionId !== "string" || body.connectionId.length > 200)) return NextResponse.json({ error: "Invalid connectionId" }, { status: 400 });
    if (body.force !== undefined && typeof body.force !== "boolean") return NextResponse.json({ error: "force must be boolean" }, { status: 400 });
    return NextResponse.json(await probeProviderModel({ provider: body.provider.trim(), model: body.model.trim(), connectionId: body.connectionId, force: body.force === true }), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return NextResponse.json({ error: error.message || "Probe failed" }, { status: 400 }); }
}
