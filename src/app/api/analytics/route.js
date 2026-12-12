import { NextResponse } from "next/server";
import { getAnalytics } from "@/lib/db/repos/analyticsRepo.js";

export const dynamic = "force-dynamic";
const RANGES = new Set(["24h", "7d", "30d"]);
const filter = (value, name) => value === undefined ? undefined : (typeof value === "string" && value.length > 0 && value.length <= 200 ? value : (() => { throw new Error(`${name} must be a non-empty string`); })());
const CATEGORIES = new Set(["rate_limit", "authentication", "timeout", "cancelled", "upstream", "invalid_request", "network", "other"]);
function integer(value, name, max) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}`);
  }
  return Number(value);
}

export async function GET(request) {
  try {
    const url = new URL(request.url);
    const range = url.searchParams.get("range") || "24h";
    if (!RANGES.has(range)) return NextResponse.json({ error: "range must be 24h, 7d, or 30d" }, { status: 400 });
    const provider = filter(url.searchParams.get("provider") || undefined, "provider");
    const model = filter(url.searchParams.get("model") || undefined, "model");
    const options = { range, provider, model };
    if (url.searchParams.has("connectionId")) {
      const value = url.searchParams.get("connectionId");
      options.connectionId = value === "" ? "" : filter(value, "connectionId");
    }
    if (url.searchParams.has("q")) {
      const value = url.searchParams.get("q").trim();
      if (value.length > 200 || /[\u0000-\u001f]/.test(value)) throw new Error("q must be at most 200 characters without control characters");
      options.q = value;
    }
    if (url.searchParams.has("outcome")) {
      const value = url.searchParams.get("outcome");
      if (!["success", "error", "cache_hit"].includes(value)) throw new Error("outcome must be success, error, or cache_hit");
      options.outcome = value;
    }
    if (url.searchParams.has("errorCategory")) {
      const value = url.searchParams.get("errorCategory");
      if (!CATEGORIES.has(value)) throw new Error("Invalid errorCategory");
      options.errorCategory = value;
    }
    if (url.searchParams.has("page")) options.page = integer(url.searchParams.get("page"), "page", 1000);
    if (url.searchParams.has("limit")) options.limit = integer(url.searchParams.get("limit"), "limit", 100);
    return NextResponse.json(await getAnalytics(options), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Failed to load analytics" }, { status: 400 });
  }
}
