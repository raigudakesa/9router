import { NextResponse } from "next/server";
import { deleteProviderConnectionsByProvider, deleteProviderNode, getProviderConnections, getProviderNodeById, updateProviderConnection, updateProviderNode } from "@/models";
import { normalizeCustomHeaders, normalizeFallbackHeaders, normalizeRenameHeaders, normalizeNodeLimits } from "@/lib/customHeaders.js";
import { normalizeTlsEmulation } from "open-sse/services/tlsEmulationClient.js";
import { normalizeHarness } from "open-sse/services/harnessTestPayload.js";

// PUT /api/provider-nodes/[id] - Update provider node
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { name, prefix, apiType, baseUrl } = body;
    const node = await getProviderNodeById(id);

    if (!node) {
      return NextResponse.json({ error: "Provider node not found" }, { status: 404 });
    }

    if (!name?.trim()) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    if (!prefix?.trim()) {
      return NextResponse.json({ error: "Prefix is required" }, { status: 400 });
    }

    // Only validate apiType for OpenAI Compatible nodes
    if (node.type === "openai-compatible" && (!apiType || !["chat", "responses"].includes(apiType))) {
      return NextResponse.json({ error: "Invalid OpenAI compatible API type" }, { status: 400 });
    }

    if (!baseUrl?.trim()) {
      return NextResponse.json({ error: "Base URL is required" }, { status: 400 });
    }

    const { headers: customHeaders, error: headerError } = normalizeCustomHeaders(body.customHeaders);
    if (headerError) {
      return NextResponse.json({ error: headerError }, { status: 400 });
    }
    const { headers: fallbackHeaders, error: fallbackError } = normalizeFallbackHeaders(body.fallbackHeaders);
    if (fallbackError) {
      return NextResponse.json({ error: fallbackError }, { status: 400 });
    }
    const { headers: renameHeaders, error: renameError } = normalizeRenameHeaders(body.renameHeaders);
    if (renameError) {
      return NextResponse.json({ error: renameError }, { status: 400 });
    }
    const limits = normalizeNodeLimits(body);
    if (limits.error) {
      return NextResponse.json({ error: limits.error }, { status: 400 });
    }

    let sanitizedBaseUrl = baseUrl.trim();
    
    // Sanitize Base URL for Anthropic Compatible
    if (node.type === "anthropic-compatible") {
      sanitizedBaseUrl = sanitizedBaseUrl.replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/messages")) {
        sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -9); // remove /messages
      }
    }

    // Sanitize Base URL for Custom Embedding (strip trailing slash and /embeddings)
    if (node.type === "custom-embedding") {
      sanitizedBaseUrl = sanitizedBaseUrl.replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/embeddings")) {
        sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -"/embeddings".length);
      }
    }

    const forceTls13Ciphers = body.forceTls13Ciphers === true;
    const tlsEmulation = normalizeTlsEmulation(body.tlsEmulation);
    const autoImpersonateUpstream = body.autoImpersonateUpstream === true;
    const updates = {
      name: name.trim(),
      prefix: prefix.trim(),
      baseUrl: sanitizedBaseUrl,
      customHeaders,
      fallbackHeaders,
      renameHeaders,
      maxConcurrency: limits.maxConcurrency,
      requestsPerMinute: limits.requestsPerMinute,
      forwardAllHeaders: limits.forwardAllHeaders,
      forceTls13Ciphers,
      tlsEmulation,
      autoImpersonateUpstream,
    };

    if (node.type === "openai-compatible") {
      updates.apiType = apiType;
      // null clears the custom test payload; absent → untouched.
      if (body.testPayload !== undefined) {
        updates.testPayload = body.testPayload && typeof body.testPayload === "object" && !Array.isArray(body.testPayload)
          ? body.testPayload
          : null;
      }
      // null turns impersonation off; absent → untouched.
      if (body.impersonateHarness !== undefined) {
        updates.impersonateHarness = normalizeHarness(body.impersonateHarness);
      }
    }

    const updated = await updateProviderNode(id, updates);

    const connections = await getProviderConnections({ provider: id });
    await Promise.all(connections.map((connection) => (
      updateProviderConnection(connection.id, {
        providerSpecificData: {
          ...(connection.providerSpecificData || {}),
          prefix: prefix.trim(),
          apiType: node.type === "openai-compatible" ? apiType : undefined,
          baseUrl: sanitizedBaseUrl,
          nodeName: updated.name,
          customHeaders,
          fallbackHeaders,
          renameHeaders,
          maxConcurrency: limits.maxConcurrency,
          requestsPerMinute: limits.requestsPerMinute,
          forwardAllHeaders: limits.forwardAllHeaders,
          forceTls13Ciphers,
          tlsEmulation,
          autoImpersonateUpstream,
        }
      })
    )));

    return NextResponse.json({ node: updated });
  } catch (error) {
    console.log("Error updating provider node:", error);
    return NextResponse.json({ error: "Failed to update provider node" }, { status: 500 });
  }
}

// DELETE /api/provider-nodes/[id] - Delete provider node and its connections
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const node = await getProviderNodeById(id);

    if (!node) {
      return NextResponse.json({ error: "Provider node not found" }, { status: 404 });
    }

    await deleteProviderConnectionsByProvider(id);
    await deleteProviderNode(id);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting provider node:", error);
    return NextResponse.json({ error: "Failed to delete provider node" }, { status: 500 });
  }
}
