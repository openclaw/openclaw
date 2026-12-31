import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveMaxActiveTranscriptBytes } from "../../context-engine/transcript-byte-limit.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { AnyAgentTool } from "../agent-tools.types.js";
import type { CodeModeExecBudget } from "../code-mode-config.types.js";
import { readGitHubPublicationToolSelection } from "../github-tool-identity-config.js";
import { isKnowledgeScribeScope } from "../knowledge-scribe-scope.js";
import {
  participationPermission,
  participationToolConstraints,
  type ParticipationCeiling,
} from "../participation-ceiling.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";
import type { ToolSearchConfig } from "../tool-search-protocol.js";
import type { describeSessionToolDefinition } from "./session-tool-definition.js";

export type ToolDefinition = ReturnType<typeof describeSessionToolDefinition>;
type PublicationListing = Omit<ToolDefinition, "mcpIdentity"> &
  Pick<AnyAgentTool, "label" | "async" | "catalogMode"> & { scope?: string };

export type ToolSurface = {
  routeKey: string;
  historyId: string | null;
  toolPolicy: string;
  tools?: ToolDefinition[];
  unresolvedToolNames?: string[];
  missingToolIdentities?: Record<string, unknown>;
  reservedNodeNames?: string[];
  catalogWebSearchCategories?: string[];
  publicationListing?: PublicationListing;
  requesterMcpListingKey?: string;
};

export function readToolCheckpointSource(entries: SessionEntry[]) {
  let modelChanged = false;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.type === "model_change") {
      modelChanged = true;
    }
    if (entry.type === "custom" && entry.customType === "openclaw.system-prompt") {
      return { pin: parseToolSurfaceCheckpoint(entry.data), modelChanged };
    }
  }
  return { pin: undefined, modelChanged };
}

export function readToolSurfaceCheckpoint(entries: SessionEntry[]) {
  const { pin, modelChanged } = readToolCheckpointSource(entries);
  return modelChanged ? undefined : pin;
}

function checkpointNames(value: unknown) {
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === "string")
    : undefined;
}

export function parseToolSurfaceCheckpoint(data: unknown) {
  return isRecord(data) && Array.isArray(data.tools)
    ? {
        prefix: data.prefix,
        routeKey: data.routeKey,
        historyId: data.historyId,
        toolPolicy: data.toolPolicy,
        requesterMcpListingKey:
          typeof data.requesterMcpListingKey === "string" ? data.requesterMcpListingKey : undefined,
        // SAFETY: the session prompt owner alone writes the tool definitions and publication listing checkpoint.
        tools: data.tools as ToolDefinition[],
        unresolvedToolNames: checkpointNames(data.unresolvedToolNames),
        missingToolIdentities: isRecord(data.missingToolIdentities)
          ? data.missingToolIdentities
          : undefined,
        reservedNodeNames: checkpointNames(data.reservedNodeNames),
        catalogWebSearchCategories: checkpointNames(data.catalogWebSearchCategories),
        // SAFETY: the session prompt owner alone checkpoints PublicationListing values; older pins omit the field.
        publicationListing: data.publicationListing as PublicationListing | undefined,
      }
    : undefined;
}

const MAX_REMEMBERED_TOOL_POLICIES = 32;
const MAX_REPORTED_SETTINGS = 12;
const rememberedToolPolicies = new Map<string, ReadonlyMap<string, string>>();

function fingerprintSettings(
  value: unknown,
  path: string[],
  output: Map<string, string>,
): ReadonlyMap<string, string> {
  const depth = path[0] === "plugins" ? (path[1] === "entries" ? 5 : 2) : 2;
  if (path.length < depth && isRecord(value) && Object.keys(value).length > 0) {
    for (const [key, child] of Object.entries(value)) {
      fingerprintSettings(child, [...path, key], output);
    }
  } else {
    output.set(path.join("."), sha256Hex(stableStringify([value])));
  }
  return output;
}

export function describeToolPolicyDifference(saved: unknown, current: string): string {
  const before = typeof saved === "string" ? rememberedToolPolicies.get(saved) : undefined;
  const after = rememberedToolPolicies.get(current);
  if (!before || !after) {
    return "unknown";
  }
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    (path) => before.get(path) !== after.get(path),
  );
  const hidden = changed.length - MAX_REPORTED_SETTINGS;
  return `${changed.slice(0, MAX_REPORTED_SETTINGS).join(",") || "none"}${hidden > 0 ? `,+${hidden} more` : ""}`;
}

export function resolveSessionToolPolicyDigest(
  config: OpenClawConfig | undefined,
  agentId: string,
  toolBindings?: Readonly<Record<string, unknown>>,
  participantSeries?: ParticipationCeiling,
  advertisedLimits?:
    | { codeModeExecBudget: CodeModeExecBudget }
    | { toolSearchDefaultLimit: number; toolSearchInclude?: ToolSearchConfig["include"] },
  orchestrator = false,
) {
  const binding = toolBindings?.knowledge_scribe;
  const scribe = isKnowledgeScribeScope(binding) ? binding : null;
  const tools = config?.tools;
  const maxActiveTranscriptBytes = resolveMaxActiveTranscriptBytes(config);
  const github = readGitHubPublicationToolSelection(config ?? {});
  const participation = participantSeries && {
    participation: participationToolConstraints(participantSeries).map((allow) =>
      [...new Set(allow)].toSorted(),
    ),
    permission: participationPermission(participantSeries),
  };
  const agentTools = config?.agents?.entries?.[agentId]?.tools;
  // Grants use membership. Reordering an allowlist must not replace the pinned prompt prefix.
  const grants = tools?.allow?.length ? { ...tools, allow: tools.allow.toSorted() } : tools;
  const digest = sha256Hex(
    stableStringify([
      grants,
      agentTools,
      config?.plugins,
      config?.mcp,
      config?.desktop,
      github,
      scribe && scribe !== "conversations" ? { scribe, readReceipt: true } : scribe,
      ...(participation ? [participation] : []),
      ...(orchestrator ? ["session-orchestrator-projects"] : []),
      ...(advertisedLimits ? [advertisedLimits] : []),
      ...(maxActiveTranscriptBytes ? [{ maxActiveTranscriptBytes }] : []),
    ]),
  );
  if (!rememberedToolPolicies.has(digest)) {
    const settings = {
      tools: grants,
      agentTools,
      plugins: config?.plugins,
      mcp: config?.mcp,
      desktop: config?.desktop,
      github,
      scribe,
      participation,
      orchestrator,
      advertisedLimits,
      maxActiveTranscriptBytes,
    };
    rememberedToolPolicies.set(digest, fingerprintSettings(settings, [], new Map()));
    pruneMapToMaxSize(rememberedToolPolicies, MAX_REMEMBERED_TOOL_POLICIES);
  }
  return digest;
}
