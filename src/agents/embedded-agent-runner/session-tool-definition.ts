import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeTranscriptJsonValue } from "../../config/sessions/transcript-json-normalize.js";
import { retainOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import {
  buildSafeToolName,
  normalizeReservedToolNames,
  sanitizeNodeIdFragment,
  TOOL_NAME_SEPARATOR,
} from "../agent-bundle-mcp-names.js";
import { getAgentToolNodeInvocation } from "../agent-tool-metadata.js";
import type { AnyAgentTool } from "../agent-tools.types.js";

export type SessionToolDefinition = Pick<AnyAgentTool, "name" | "description" | "parameters"> & {
  mcpIdentity?: string | null;
};

export function isUnverifiedMcpName(name: string, identity?: string | null): boolean {
  return identity === undefined && name.includes(TOOL_NAME_SEPARATOR);
}

export function isLegacyNodeTool(definition: SessionToolDefinition): boolean {
  return (
    definition.mcpIdentity === undefined &&
    definition.description?.includes(" (node: ") &&
    definition.description.endsWith(")")
  );
}

export function sessionToolMcpIdentity(tool: Pick<AnyAgentTool, "name">): string | null {
  const mcp = getPluginToolMeta(tool)?.mcp;
  const invocation = getAgentToolNodeInvocation(tool);
  if (!mcp && !invocation) {
    return null;
  }
  return JSON.stringify([
    mcp?.serverName ?? null,
    invocation?.nodeId ?? mcp?.node?.id ?? null,
    invocation?.command ?? null,
    mcp?.operation ?? null,
    mcp?.toolName ?? null,
    mcp?.oauthConnectBootstrap === true,
  ]);
}

export function createSessionToolNameResolver(
  bindings: ReadonlyMap<string, string | undefined> | undefined,
  reserved: ReadonlySet<string>,
  rebindSaved = false,
) {
  const byIdentity = new Map<string, string[]>();
  for (const [name, id] of bindings ?? []) {
    if (id && (rebindSaved || !reserved.has(name.toLowerCase()))) {
      const names = byIdentity.get(id) ?? [];
      names.push(name);
      byIdentity.set(id, names);
    }
  }
  return (allowedNames: () => Iterable<string>) => {
    let occupied: Set<string> | undefined;
    return (tool: AnyAgentTool) => {
      const identity = sessionToolMcpIdentity(tool);
      const own = identity === null ? undefined : byIdentity.get(identity);
      if (own?.length) {
        return own;
      }
      if (!reserved.has(tool.name.toLowerCase())) {
        return [tool.name];
      }
      const mcp = getPluginToolMeta(tool)?.mcp;
      const node = getAgentToolNodeInvocation(tool);
      const serverName = mcp?.safeServerName ?? (node && sanitizeNodeIdFragment(node.nodeId));
      if (!serverName) {
        return [];
      }
      occupied ??= normalizeReservedToolNames([
        ...reserved,
        ...(bindings?.keys() ?? []),
        ...allowedNames(),
      ]);
      const name = buildSafeToolName({
        serverName,
        toolName: mcp?.toolName ?? tool.name,
        reservedNames: occupied,
      });
      occupied.add(name.toLowerCase());
      return [name];
    };
  };
}

export function indexSessionTools(tools: readonly AnyAgentTool[]): Map<string, AnyAgentTool> {
  return new Map(tools.map((tool) => [sessionToolMcpIdentity(tool) ?? tool.name, tool]));
}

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
  return a || b
    ? (a?.canonicalFingerprint ?? sha256Hex(stableStringify(left))) ===
        (b?.canonicalFingerprint ?? sha256Hex(stableStringify(right)))
    : stableStringify(left) === stableStringify(right);
}
