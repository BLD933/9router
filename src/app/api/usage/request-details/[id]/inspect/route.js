import { inspectRequest } from "@/lib/services/requestInspectorServer.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request, { params }) {
  const { id } = await params;
  return inspectRequest(request, id);
}
