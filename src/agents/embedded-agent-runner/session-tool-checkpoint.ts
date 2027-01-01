import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveMaxActiveTranscriptBytes } from "../../context-engine/transcript-byte-limit.js";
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
        // SAFETY: the session prompt owner alone checkpoints PublicationListing values; older pins omit the field.
        publicationListing: data.publicationListing as PublicationListing | undefined,
      }
    : undefined;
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
  return sha256Hex(
    stableStringify([
      // Grants use membership. Reordering an allowlist must not replace the pinned prompt prefix.
      tools?.allow?.length ? { ...tools, allow: tools.allow.toSorted() } : tools,
      config?.agents?.entries?.[agentId]?.tools,
      config?.plugins,
      config?.mcp,
      config?.desktop,
      readGitHubPublicationToolSelection(config ?? {}),
      scribe && scribe !== "conversations" ? { scribe, readReceipt: true } : scribe,
      ...(participantSeries
        ? [
            {
              participation: participationToolConstraints(participantSeries).map((allow) =>
                [...new Set(allow)].toSorted(),
              ),
              permission: participationPermission(participantSeries),
            },
          ]
        : []),
      ...(orchestrator ? ["session-orchestrator-projects"] : []),
      ...(advertisedLimits ? [advertisedLimits] : []),
      ...(maxActiveTranscriptBytes ? [{ maxActiveTranscriptBytes }] : []),
    ]),
  );
}
