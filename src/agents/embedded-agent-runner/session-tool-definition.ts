import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeTranscriptJsonValue } from "../../config/sessions/transcript-json-normalize.js";
import { retainOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { getAgentToolNodeInvocation } from "../agent-tool-metadata.js";
import type { AnyAgentTool } from "../agent-tools.types.js";

export type SessionToolDefinition = Pick<AnyAgentTool, "name" | "description" | "parameters"> & {
  mcpIdentity?: string | null;
};

export function sessionToolMcpIdentity(tool: Pick<AnyAgentTool, "name">): string | null {
  const mcp = getPluginToolMeta(tool)?.mcp;
  if (!mcp) {
    return null;
  }
  const invocation = getAgentToolNodeInvocation(tool);
  return JSON.stringify([
    mcp.serverName,
    invocation?.nodeId ?? mcp.node?.id ?? null,
    invocation?.command ?? null,
    mcp.operation,
    mcp.toolName,
    mcp.oauthConnectBootstrap === true,
  ]);
}

export function indexSessionTools(tools: readonly AnyAgentTool[]): Map<string, AnyAgentTool> {
  return new Map(tools.map((tool) => [sessionToolMcpIdentity(tool) ?? tool.name, tool]));
}

// One current descriptor per live schema publication; retired schemas release their slot.
const publishedToolDefinitions = new WeakMap<object, SessionToolDefinition>();

export function describeSessionToolDefinition(
  tool: Pick<AnyAgentTool, "name" | "description" | "parameters">,
): SessionToolDefinition {
  const { name, description, parameters } = tool;
  const mcpIdentity = sessionToolMcpIdentity(tool);
  const published = getPublishedRuntimeToolInputSchema(parameters);
  const previous = published && publishedToolDefinitions.get(published);
  if (
    previous &&
    previous.name === name &&
    previous.description === description &&
    previous.mcpIdentity === mcpIdentity
  ) {
    return previous;
  }
  const definition = { name, description, parameters, mcpIdentity };
  if (published) {
    retainOwnedTranscriptPayload(parameters);
    // Detach name/description backing once and seal the descriptor at the transcript boundary.
    normalizeTranscriptJsonValue({ definition }, "");
    publishedToolDefinitions.set(published, definition);
  }
  return definition;
}

export function sameToolParameters(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  const a = getPublishedRuntimeToolInputSchema(left);
  const b = getPublishedRuntimeToolInputSchema(right);
  // Restored transcript pins have no publication fact; derive only their side.
  return a || b
    ? (a?.canonicalFingerprint ?? sha256Hex(stableStringify(left))) ===
        (b?.canonicalFingerprint ?? sha256Hex(stableStringify(right)))
    : stableStringify(left) === stableStringify(right);
}
