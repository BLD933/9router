import { NextResponse } from "next/server";
import { createProviderNode, getProviderNodes, updateProviderNode } from "@/models";
import { OPENAI_COMPATIBLE_PREFIX, ANTHROPIC_COMPATIBLE_PREFIX, CUSTOM_EMBEDDING_PREFIX } from "@/shared/constants/providers";
import { generateId } from "@/shared/utils";
import { validateProviderQuirks } from "open-sse/services/providerQuirks.js";

export const dynamic = "force-dynamic";

const OPENAI_COMPATIBLE_DEFAULTS = { baseUrl: "https://api.openai.com/v1" };
const ANTHROPIC_COMPATIBLE_DEFAULTS = { baseUrl: "https://api.anthropic.com/v1" };
const CUSTOM_EMBEDDING_DEFAULTS = { baseUrl: "https://api.openai.com/v1" };

function readNodeQuirks(body) {
  const candidate = {};
  for (const key of ["authHeader", "customHeaders", "bodyOverrides"]) {
    if (body[key] !== undefined && body[key] !== null) candidate[key] = body[key];
  }
  return validateProviderQuirks(candidate);
}

async function persistNodeQuirks(node, quirks) {
  return Object.keys(quirks).length ? updateProviderNode(node.id, quirks) : node;
}

export async function GET() {
  try {
    const nodes = await getProviderNodes();
    return NextResponse.json({ nodes });
  } catch (error) {
    console.log("Error fetching provider nodes:", error);
    return NextResponse.json({ error: "Failed to fetch provider nodes" }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    const { name, prefix, apiType, baseUrl, type } = body;
    const quirks = readNodeQuirks(body);
    if (quirks.error) return NextResponse.json({ error: quirks.error }, { status: 400 });
    if (!name?.trim()) return NextResponse.json({ error: "Name is required" }, { status: 400 });
    if (!prefix?.trim()) return NextResponse.json({ error: "Prefix is required" }, { status: 400 });
    const nodeType = type || "openai-compatible";

    if (nodeType === "openai-compatible") {
      if (!apiType || !["chat", "responses"].includes(apiType)) return NextResponse.json({ error: "Invalid OpenAI compatible API type" }, { status: 400 });
      const created = await createProviderNode({
        id: `${OPENAI_COMPATIBLE_PREFIX}${apiType}-${generateId()}`,
        type: "openai-compatible", prefix: prefix.trim(), apiType,
        baseUrl: (baseUrl || OPENAI_COMPATIBLE_DEFAULTS.baseUrl).trim(), name: name.trim(),
      });
      return NextResponse.json({ node: await persistNodeQuirks(created, quirks.value) }, { status: 201 });
    }

    if (nodeType === "custom-embedding") {
      let sanitizedBaseUrl = (baseUrl || CUSTOM_EMBEDDING_DEFAULTS.baseUrl).trim().replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/embeddings")) sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -"/embeddings".length);
      const created = await createProviderNode({
        id: `${CUSTOM_EMBEDDING_PREFIX}${generateId()}`,
        type: "custom-embedding", prefix: prefix.trim(), baseUrl: sanitizedBaseUrl, name: name.trim(),
      });
      return NextResponse.json({ node: await persistNodeQuirks(created, quirks.value) }, { status: 201 });
    }

    if (nodeType === "anthropic-compatible") {
      let sanitizedBaseUrl = (baseUrl || ANTHROPIC_COMPATIBLE_DEFAULTS.baseUrl).trim().replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/messages")) sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -9);
      const created = await createProviderNode({
        id: `${ANTHROPIC_COMPATIBLE_PREFIX}${generateId()}`,
        type: "anthropic-compatible", prefix: prefix.trim(), baseUrl: sanitizedBaseUrl, name: name.trim(),
      });
      return NextResponse.json({ node: await persistNodeQuirks(created, quirks.value) }, { status: 201 });
    }

    return NextResponse.json({ error: "Invalid provider node type" }, { status: 400 });
  } catch (error) {
    console.log("Error creating provider node:", error);
    return NextResponse.json({ error: "Failed to create provider node" }, { status: 500 });
  }
}
