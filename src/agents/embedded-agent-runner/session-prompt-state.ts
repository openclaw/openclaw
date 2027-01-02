import { stripSystemPromptCacheBoundary } from "@openclaw/ai/internal/shared";
import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isCompletedModelReply } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import { normalizeTranscriptJsonValue } from "../../config/sessions/transcript-json-normalize.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { ToolResultMessage } from "../../llm/types.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  buildSafeToolName,
  normalizeReservedToolNames,
  safeToolNameCandidate,
  sanitizeNodeIdFragment,
  TOOL_NAME_SEPARATOR,
} from "../agent-bundle-mcp-names.js";
import {
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
} from "../agent-tool-availability.js";
import {
  copyAgentToolMetadata,
  getAgentToolListingScope,
  getAgentToolNodeInvocation,
} from "../agent-tool-metadata.js";
import type { ClientToolDefinition } from "../command/shared-types.js";
import type { AgentMessage } from "../runtime/index.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";
import { shareSystemPromptPrefix } from "../sessions/system-prompt-pool.js";
import { createMcpServerToolDenyMatcher, createToolPolicyMatcher } from "../tool-policy-match.js";
import {
  readToolUsageRankingSnapshot,
  type ToolUsageRankingSnapshot,
} from "../tool-usage-ranking.js";
import type { AnyAgentTool } from "../tools/common.js";
import { isBuiltInMobileUiTool, MOBILE_UI_TOOL_NAME } from "../tools/mobile-ui-tool-name.js";
import {
  prepareCacheTtlCheckpoint,
  serializeCacheTtlToolResultProjections,
  type CacheTtlCheckpoint,
  type CacheTtlProjectionInput,
} from "./cache-ttl-checkpoint.js";
import { log } from "./logger.js";
import { createReplayAnswerPredicate } from "./replay-history-sanitization.js";
import { buildSystemUpdateMessage } from "./run/runtime-context-prompt.js";
import { promptDelta } from "./session-prompt-delta.js";
import { resolvePromptHistoryId } from "./session-prompt-history-id.js";
import {
  promptUpdateKeeps,
  sentPromptUpdates,
  SYSTEM_PROMPT_UPDATE_HEADER,
  reconcilePromptUpdate,
} from "./session-prompt-update.js";
import {
  readToolCheckpointSource,
  readToolSurfaceCheckpoint,
  type ToolDefinition,
  type ToolSurface,
} from "./session-tool-checkpoint.js";
import {
  describeSessionToolDefinition,
  indexSessionTools,
  isLegacyNodeTool,
  isUnverifiedMcpName,
  sameToolParameters,
  sessionToolMcpIdentity,
} from "./session-tool-definition.js";
import { collectAllowedToolNames } from "./tool-name-allowlist.js";

export type ToolResultPromptProjectionState = CacheTtlProjectionInput & {
  cacheTtlCheckpoint?: CacheTtlCheckpoint | null;
};

type EmbeddedSessionPromptState = {
  activeAttempts: number;
  usageRanking?: {
    routeKey: string;
    historyId: string | null;
    snapshot?: ToolUsageRankingSnapshot;
  };
  persistedUsageRanking?: ToolUsageRankingSnapshot;
  toolResults: ToolResultPromptProjectionState;
  systemPrompt?: SystemPromptSeries;
  pendingSystemPrompt?: SystemPromptSeries;
  systemPromptRouteKey?: string;
  historyBoundary?: { count: number; id: string | null };
  toolSurface?: ToolSurface;
  pendingToolSurface?: ToolSurface;
};

type SystemPromptSeries = {
  prefix: string;
  hash: string;
  renderedPrefix: string;
  routeKey: string;
  historyId: string | null;
  boundaryCount?: number;
  permissionNotice?: string;
  usageRanking?: ToolUsageRankingSnapshot;
  restart: boolean;
  provisional?: { toolSurface?: ToolSurface };
};

const SYSTEM_PROMPT_ROUTE_PARTS = [
  "provider",
  "model",
  "api",
  "baseUrl",
  null,
  "personalProfile",
  "harness",
  "surface",
  "wireModel",
] as const;
type SystemPromptRoutePart = Exclude<(typeof SYSTEM_PROMPT_ROUTE_PARTS)[number], null>;
type SystemPromptRestartReason =
  | "new"
  | "history"
  | "model-change"
  | "requester-mcp-listing"
  | `route:${SystemPromptRoutePart}`;
export type SystemPromptSeriesStatus = "pinned" | `restarted:${SystemPromptRestartReason}`;

export function buildSystemPromptRouteKey(
  route: Partial<Record<SystemPromptRoutePart, string | boolean | undefined>>,
): string {
  const parts = SYSTEM_PROMPT_ROUTE_PARTS.map((part) => (part === null ? false : route[part]));
  // A configured alias can change targets without a model_change marker.
  // Keep existing checkpoint bytes when the selected ID is the wire ID.
  if (route.wireModel === undefined || route.wireModel === route.model) {
    parts.pop();
  }
  return JSON.stringify(parts);
}

type SystemPromptRoute = Partial<Record<SystemPromptRoutePart, unknown>>;

export function parseSystemPromptRouteKey(routeKey: unknown): SystemPromptRoute | undefined {
  if (typeof routeKey !== "string") {
    return undefined;
  }
  let parts: unknown;
  try {
    parts = JSON.parse(routeKey);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parts)) {
    return undefined;
  }
  const route: SystemPromptRoute = {};
  SYSTEM_PROMPT_ROUTE_PARTS.forEach((part, index) => {
    if (part !== null) {
      route[part] = parts[index];
    }
  });
  route.wireModel ??= route.model;
  return route;
}

type ActivePromptModel = {
  provider: string;
  modelId: string;
  model: { id?: string; wireModelId?: string; api: string; baseUrl?: string };
};

export function matchesSystemPromptModel(
  route: SystemPromptRoute,
  active: ActivePromptModel,
): boolean {
  return (
    route.provider === active.provider &&
    route.model === active.modelId &&
    route.wireModel === (active.model.wireModelId ?? active.model.id ?? active.modelId) &&
    route.api === active.model.api &&
    route.baseUrl === (active.model.baseUrl ?? null)
  );
}

function sameSystemPromptRoute(
  previous: unknown,
  current: string,
  ignoreAudience = false,
): boolean {
  if (previous === current) {
    return true;
  }
  const before = parseSystemPromptRouteKey(previous);
  const after = before && parseSystemPromptRouteKey(current);
  const read = (route: SystemPromptRoute, part: SystemPromptRoutePart) =>
    ignoreAudience && part === "surface"
      ? String(route.surface).replace(/:shared$/u, "")
      : route[part];
  return Boolean(
    before &&
    after &&
    SYSTEM_PROMPT_ROUTE_PARTS.every(
      (part) => part === null || read(before, part) === read(after, part),
    ),
  );
}

function changedPromptRoutePart(previous: unknown, current: string): SystemPromptRestartReason {
  const before = parseSystemPromptRouteKey(previous);
  const after = parseSystemPromptRouteKey(current);
  const part =
    before && after
      ? SYSTEM_PROMPT_ROUTE_PARTS.find((name) => name !== null && before[name] !== after[name])
      : undefined;
  return part ? `route:${part}` : "new";
}

type ToolScope = {
  state: EmbeddedSessionPromptState;
  routeKey: string;
  toolPolicy: string;
  entries: SessionEntry[];
  historyBoundaryCount?: number;
  requesterMcpListingKey?: string;
};

type SavedToolScope = ToolScope & { snapshot?: ReturnType<typeof readSessionToolSnapshot> };
type ToolSurfaceInput = SavedToolScope & { tools: AnyAgentTool[] };

export async function prepareSessionToolUsageRanking(params: {
  state: EmbeddedSessionPromptState;
  routeKey: string;
  entries: SessionEntry[];
  historyBoundaryCount?: number;
  enabled: boolean;
  catalogIds: readonly string[];
  inherited?: ToolUsageRankingSnapshot;
  now: number;
  readUsage: (sightings: Readonly<Record<string, number>>) => Promise<{
    rankedIds: readonly string[];
    firstSeen: Readonly<Record<string, number>>;
  }>;
}): Promise<ToolUsageRankingSnapshot | undefined> {
  const historyId = resolvePromptHistoryId(params);
  const markerIndex = params.entries.findLastIndex(
    (entry) => entry.type === "custom" && entry.customType === "openclaw.system-prompt",
  );
  const marker = params.entries[markerIndex];
  const data = marker?.type === "custom" && isRecord(marker.data) ? marker.data : undefined;
  const afterModelChange = params.entries
    .slice(markerIndex + 1)
    .some((entry) => entry.type === "model_change");
  const previous = params.state.usageRanking;
  if (!previous) {
    params.state.persistedUsageRanking = readToolUsageRankingSnapshot(data?.usageRanking);
  }
  const sameBoundary = previous
    ? previous.routeKey === params.routeKey && previous.historyId === historyId
    : sameSystemPromptRoute(data?.routeKey, params.routeKey) &&
      data?.historyId === historyId &&
      !afterModelChange;
  let snapshot = sameBoundary
    ? previous
      ? previous.snapshot
      : params.state.persistedUsageRanking
    : undefined;
  const frozen = snapshot;
  if (!sameBoundary && params.enabled) {
    const inherited = !data && !historyId ? params.inherited : undefined;
    const allowed = new Set(params.catalogIds);
    const seen = previous?.snapshot?.newcomers ?? params.state.persistedUsageRanking?.newcomers;
    const usage = inherited
      ? { rankedIds: inherited.orderedToolIds, firstSeen: inherited.newcomers }
      : await params.readUsage(
          Object.fromEntries(params.catalogIds.map((id) => [id, seen?.[id] ?? params.now])),
        );
    snapshot = {
      version: 1,
      at: inherited?.at ?? params.now,
      orderedToolIds: usage.rankedIds.filter((id) => allowed.has(id)),
      newcomers: Object.fromEntries(
        params.catalogIds.map((id) => [id, usage.firstSeen?.[id] ?? params.now]),
      ),
    };
  } else if (frozen && params.catalogIds.some((id) => frozen.newcomers?.[id] === undefined)) {
    // A tool missing from this turn's catalog (an MCP server reconnecting) keeps its learned
    // rank: rendering skips absent rows, and the frozen order returns intact with the tool.
    snapshot = {
      ...frozen,
      newcomers: {
        ...frozen.newcomers,
        ...Object.fromEntries(
          params.catalogIds
            .filter((id) => frozen.newcomers?.[id] === undefined)
            .map((id) => [id, params.now]),
        ),
      },
    };
  }
  params.state.usageRanking = { routeKey: params.routeKey, historyId, snapshot };
  return snapshot;
}

export function getSessionToolUsageRanking(
  sessionId: string,
): ToolUsageRankingSnapshot | undefined {
  return sessionPromptStates.get(sessionId)?.usageRanking?.snapshot;
}

function findSessionToolSurface(params: SavedToolScope) {
  const historyId = params.snapshot ? params.snapshot.historyId : resolvePromptHistoryId(params);
  const restored = (): ToolSurface | undefined => {
    const pin = params.snapshot ? params.snapshot.pin : readToolSurfaceCheckpoint(params.entries);
    return pin &&
      sameSystemPromptRoute(pin.routeKey, params.routeKey) &&
      pin.historyId === historyId &&
      pin.toolPolicy === params.toolPolicy
      ? {
          routeKey: params.routeKey,
          historyId,
          toolPolicy: params.toolPolicy,
          tools: pin.tools,
          unresolvedToolNames: pin.unresolvedToolNames,
          missingToolIdentities: pin.missingToolIdentities,
          reservedNodeNames: pin.reservedNodeNames,
          publicationListing: pin.publicationListing,
          requesterMcpListingKey: pin.requesterMcpListingKey,
        }
      : undefined;
  };
  const candidate =
    params.state.pendingToolSurface ??
    (params.snapshot?.modelChanged ? undefined : (params.state.toolSurface ?? restored()));
  const known =
    candidate?.routeKey === params.routeKey &&
    candidate.historyId === historyId &&
    candidate.toolPolicy === params.toolPolicy
      ? candidate
      : undefined;
  return { known, historyId };
}

export function hasSessionToolPin(
  params: SavedToolScope & { coveredToolNames?: readonly string[] },
): boolean {
  const { known } = findSessionToolSurface(params);
  if (
    !known?.tools ||
    (params.requesterMcpListingKey !== undefined &&
      params.requesterMcpListingKey !== known.requesterMcpListingKey)
  ) {
    return false;
  }
  const names = new Set(known.tools.map((tool) => tool.name));
  return (params.coveredToolNames ?? []).every((name) => names.has(name));
}

function resolveSessionToolSurface(params: SavedToolScope) {
  const found = findSessionToolSurface(params);
  params.state.toolSurface = params.state.pendingToolSurface
    ? params.state.toolSurface
    : found.known;
  return found;
}

export function readSessionPinnedTools(
  params: SavedToolScope,
): readonly ToolDefinition[] | undefined {
  const { known } = resolveSessionToolSurface(params);
  if (
    params.requesterMcpListingKey !== undefined &&
    params.requesterMcpListingKey !== known?.requesterMcpListingKey
  ) {
    return undefined;
  }
  return known?.tools;
}

const unavailableIdentity = "legacy:unavailable";
const reservedMcpIdentity = "mcp:reserved";

export function readSessionToolSnapshot(params: ToolScope) {
  const source = {
    historyId: resolvePromptHistoryId(params),
    leaf: params.entries.at(-1),
    boundary: params.historyBoundaryCount,
    requester: params.requesterMcpListingKey,
  };
  const { pin: stored, modelChanged } = readToolCheckpointSource(params.entries);
  const current = params.state.pendingToolSurface ?? params.state.toolSurface;
  const pin = current?.tools && current.historyId === source.historyId ? current : stored;
  if (!pin || pin.historyId !== source.historyId) {
    return {
      ...source,
      pin: undefined,
      bindings: undefined,
      requesterChanged: false,
      modelChanged,
    };
  }
  const sameRoute = !modelChanged && sameSystemPromptRoute(pin.routeKey, params.routeKey, true);
  const requesterChanged =
    params.requesterMcpListingKey !== undefined &&
    params.requesterMcpListingKey !== pin.requesterMcpListingKey;
  const bindings = savedToolBindings(pin, sameRoute);
  return {
    ...source,
    pin: modelChanged ? undefined : pin,
    bindings,
    requesterChanged,
    modelChanged,
  };
}

function savedToolBindings(
  pin: Pick<
    ToolSurface,
    "tools" | "unresolvedToolNames" | "reservedNodeNames" | "missingToolIdentities"
  >,
  sameRoute: boolean,
) {
  let bindings: Map<string, string | undefined> | undefined;
  const missingIdentity = (name: string) => {
    const identity = sameRoute ? pin.missingToolIdentities?.[name] : undefined;
    return typeof identity === "string" ? identity : undefined;
  };
  for (const name of pin.unresolvedToolNames ?? []) {
    (bindings ??= new Map()).set(name, missingIdentity(name));
  }
  for (const name of pin.reservedNodeNames ?? []) {
    (bindings ??= new Map()).set(name, reservedMcpIdentity);
  }
  for (const definition of pin.tools ?? []) {
    const { name, mcpIdentity } = definition;
    if (
      isLegacyNodeTool(definition) ||
      (mcpIdentity === unavailableIdentity && !isUnverifiedMcpName(name))
    ) {
      (bindings ??= new Map()).set(name, reservedMcpIdentity);
    } else if (mcpIdentity === undefined || mcpIdentity === unavailableIdentity) {
      (bindings ??= new Map()).set(name, mcpIdentity && missingIdentity(name));
    } else if (mcpIdentity !== null) {
      (bindings ??= new Map()).set(name, sameRoute ? mcpIdentity : reservedMcpIdentity);
    }
  }
  return bindings;
}

type ToolBindingScope =
  | SavedToolScope
  | Pick<ToolSurface, "tools" | "unresolvedToolNames" | "reservedNodeNames">;

function sessionBindings(params: ToolBindingScope) {
  return "entries" in params
    ? (params.snapshot ?? readSessionToolSnapshot(params)).bindings
    : savedToolBindings(params, true);
}

function isReservedBinding(name: string, identity: string | undefined): boolean {
  return identity !== undefined || isUnverifiedMcpName(name);
}

export function readReservedMcpNames(params: ToolBindingScope): string[] {
  const names: string[] = [];
  for (const [name, identity] of sessionBindings(params) ?? []) {
    if (isReservedBinding(name, identity)) {
      names.push(name);
    }
  }
  return names;
}

export function readSessionToolReservations(
  params: ToolBindingScope,
  tools: readonly AnyAgentTool[],
): Set<string> | undefined {
  const bindings = sessionBindings(params);
  let reserved: Set<string> | undefined;
  if (bindings) {
    const byName = new Map(
      Array.from(bindings, ([name, identity]) => [name.toLowerCase(), identity]),
    );
    for (const tool of tools) {
      const name = tool.name.toLowerCase();
      if (!byName.has(name)) {
        continue;
      }
      const saved = byName.get(name);
      const live = sessionToolMcpIdentity(tool);
      if (saved === undefined ? isUnverifiedMcpName(tool.name) || live !== null : saved !== live) {
        (reserved ??= new Set()).add(tool.name);
      }
    }
  }
  return reserved;
}

export function prepareSessionPublicationToolListing(
  params: ToolSurfaceInput & { refresh?: boolean },
): AnyAgentTool[] {
  const current = params.tools.find((tool) => tool.name === "github_publish");
  const scope = current && getAgentToolListingScope(current);
  if (!current || scope === undefined) {
    return params.tools;
  }
  const { known, historyId } = resolveSessionToolSurface(params);
  const previous = known?.publicationListing;
  const { name, description, parameters } =
    known?.tools?.find((tool) => tool.name === current.name) ??
    describeSessionToolDefinition(current);
  const listing =
    previous && (known?.tools !== undefined || (previous.scope === scope && !params.refresh))
      ? previous
      : {
          scope,
          name,
          description,
          parameters,
          label: current.label,
          async: current.async,
          catalogMode: current.catalogMode,
        };
  if (listing !== previous) {
    params.state.pendingToolSurface = {
      ...(known ?? { routeKey: params.routeKey, historyId, toolPolicy: params.toolPolicy }),
      publicationListing: listing,
    };
  }
  const { scope: _scope, ...pin } = listing;
  if (
    pin.description === current.description &&
    pin.label === current.label &&
    pin.async === current.async &&
    pin.catalogMode === current.catalogMode &&
    sameToolParameters(pin.parameters, current.parameters)
  ) {
    return params.tools;
  }
  return params.tools.map((tool) =>
    tool === current
      ? copyAgentToolMetadata(tool, {
          ...tool,
          ...pin,
          async: pin.async,
          catalogMode: pin.catalogMode,
        })
      : tool,
  );
}

const reportedToolDefinitionDrift = resolveGlobalSingleton(
  Symbol.for("openclaw.embeddedSessionToolDefinitionDrift"),
  () => new Map<string, Set<string>>(),
);

function describeToolDefinitionDrift(pin: ToolDefinition, tool: AnyAgentTool): string[] {
  const fields = pin.description === tool.description ? [] : ["description"];
  if (!sameToolParameters(pin.parameters, tool.parameters)) {
    const pinned = isRecord(pin.parameters) ? pin.parameters : {};
    const built = isRecord(tool.parameters) ? tool.parameters : {};
    const pinnedProperties = isRecord(pinned.properties) ? pinned.properties : {};
    const builtProperties = isRecord(built.properties) ? built.properties : {};
    const properties = [
      ...new Set([...Object.keys(pinnedProperties), ...Object.keys(builtProperties)]),
    ].filter(
      (name) => stableStringify(pinnedProperties[name]) !== stableStringify(builtProperties[name]),
    );
    fields.push(
      ...(properties.length > 0
        ? properties.map((name) => `parameters.properties.${name}`)
        : ["parameters"]),
    );
  }
  return fields;
}

export function prepareSessionToolSurface(
  params: ToolSurfaceInput & {
    sessionId?: string;
    mobileUiUnavailable?: boolean;
    absentPluginNodeOffers?: ReadonlyMap<string, boolean>;
    sessionToolDenylist?: string[];
    legacyRefusalAliases?: ReadonlySet<string>;
    clientTools?: ClientToolDefinition[];
  },
): AnyAgentTool[] {
  const snapshot = params.snapshot ?? readSessionToolSnapshot(params);
  const { known, historyId } = resolveSessionToolSurface({ ...params, snapshot });
  const requesterMcpListingKey = params.requesterMcpListingKey ?? known?.requesterMcpListingKey;
  let pinned = requesterMcpListingKey === known?.requesterMcpListingKey ? known?.tools : undefined;
  const built = indexSessionTools(params.tools);
  const pending = pinned && known?.unresolvedToolNames && new Set(known.unresolvedToolNames);
  let recovered: ToolDefinition[] | undefined;
  const reported = params.sessionId
    ? (reportedToolDefinitionDrift.get(params.sessionId) ?? new Set<string>())
    : new Set<string>();
  const savedTools = pinned ?? [];
  for (const [i, pin] of savedTools.entries()) {
    const verified =
      pin.mcpIdentity === unavailableIdentity && !params.legacyRefusalAliases?.has(pin.name)
        ? snapshot.bindings?.get(pin.name)
        : undefined;
    const tool = built.get(verified ?? pin.mcpIdentity ?? pin.name);
    if (
      tool &&
      (verified || (pending?.has(pin.name) && pin.mcpIdentity === sessionToolMcpIdentity(tool)))
    ) {
      (recovered ??= savedTools.slice())[i] = {
        ...describeSessionToolDefinition(tool),
        name: pin.name,
      };
      continue;
    }
    if (!tool || pin.name === "computer" || reported.has(pin.name)) {
      continue;
    }
    const fields = describeToolDefinitionDrift(pin, tool);
    if (fields.length > 0) {
      reported.add(pin.name);
      log.info(
        `[prompt-cache] tool definition differs from the session pin; serving the pinned definition: tool=${pin.name} fields=${fields.join(",")}${params.sessionId ? ` sessionId=${params.sessionId}` : ""}`,
      );
    }
  }
  if (params.sessionId && reported.size > 0) {
    reportedToolDefinitionDrift.delete(params.sessionId);
    reportedToolDefinitionDrift.set(params.sessionId, reported);
    pruneMapToMaxSize(reportedToolDefinitionDrift, MAX_SESSION_PROMPT_STATES);
  }
  let additions: AnyAgentTool[] | undefined;
  const legacy = pinned?.some((tool) => tool.mcpIdentity === undefined);
  let unverified: string[] | undefined;
  if (pinned && !legacy && snapshot.bindings) {
    for (const [name, identity] of snapshot.bindings) {
      if (known?.missingToolIdentities?.[name] || isUnverifiedMcpName(name, identity)) {
        (unverified ??= []).push(name);
      }
    }
  }
  const mobileUi = built.get(MOBILE_UI_TOOL_NAME);
  const isNodeOffer = (tool: AnyAgentTool) =>
    isBuiltInMobileUiTool(tool) || Boolean(getPluginToolMeta(tool)?.nodeToolOffer);
  const appendNodeOffers =
    pinned &&
    (mobileUi !== undefined || params.tools.some((tool) => getPluginToolMeta(tool)?.nodeToolOffer));
  if (
    pinned &&
    !legacy &&
    (unverified || params.legacyRefusalAliases?.size || pending?.size || appendNodeOffers)
  ) {
    const existing = recovered ?? pinned;
    const listed = new Set(existing.map((tool) => tool.mcpIdentity ?? tool.name));
    const reservedNames = appendNodeOffers
      ? normalizeReservedToolNames(existing.map((tool) => tool.name))
      : undefined;
    for (const [identity, tool] of built) {
      if (listed.has(identity)) {
        continue;
      }
      const nodeOffer = isNodeOffer(tool);
      if (nodeOffer && reservedNames?.has(tool.name.toLowerCase())) {
        continue;
      }
      const mcp = getPluginToolMeta(tool)?.mcp;
      const returning = mcp
        ? Object.values(known?.missingToolIdentities ?? {}).includes(identity) ||
          params.legacyRefusalAliases?.has(tool.name) ||
          unverified?.some((name) => {
            const candidate = (attempt: number) =>
              safeToolNameCandidate({
                serverName: mcp.safeServerName,
                toolName: mcp.toolName,
                attempt,
              });
            const suffix = /-(\d+)$/.exec(name);
            return candidate(1) === name || (suffix && candidate(Number(suffix[1])) === name);
          })
        : params.legacyRefusalAliases?.has(tool.name) ||
          (pending?.has(tool.name) && !isUnverifiedMcpName(tool.name));
      if (returning || (nodeOffer && isAgentToolExecutionAvailable(tool))) {
        (additions ??= []).push(tool);
      }
    }
  }
  if (!pinned || additions || legacy || recovered) {
    const bindings = snapshot.bindings;
    const fresh = !pinned;
    const rebuilding = fresh || legacy;
    const unavailable = (
      name: string,
      mcpIdentity: string | null = bindings?.has(name) &&
      !isReservedBinding(name, bindings.get(name))
        ? null
        : unavailableIdentity,
    ): ToolDefinition => ({
      name,
      description: "This saved tool name is no longer available. Choose a current tool.",
      parameters: { type: "object", properties: {} },
      mcpIdentity,
    });
    let rebound: Set<AnyAgentTool> | undefined;
    if (!pinned && bindings) {
      pinned = [];
      for (const [name, identity] of bindings) {
        if (identity === undefined) {
          continue;
        }
        if (snapshot.requesterChanged || identity === reservedMcpIdentity) {
          if (built.has(name)) {
            pinned.push(unavailable(name, reservedMcpIdentity));
          }
          continue;
        }
        const current = built.get(identity);
        if (current) {
          pinned.push({ ...describeSessionToolDefinition(current), name });
          (rebound ??= new Set()).add(current);
        } else if (snapshot.pin?.missingToolIdentities?.[name] !== identity) {
          pinned.push(unavailable(name, identity));
        }
      }
    } else if (legacy && pinned) {
      pinned = pinned.map((definition) => {
        if (definition.mcpIdentity !== undefined) {
          return definition;
        }
        if (isLegacyNodeTool(definition) || isUnverifiedMcpName(definition.name)) {
          return unavailable(definition.name);
        }
        const current = built.get(definition.name);
        return current
          ? describeSessionToolDefinition(current)
          : unavailable(definition.name, null);
      });
    } else {
      pinned = recovered ?? pinned?.slice() ?? [];
    }
    const reserved = normalizeReservedToolNames(pinned.map((tool) => tool.name));
    for (const name of params.legacyRefusalAliases ?? []) {
      if (!reserved.has(name.toLowerCase())) {
        reserved.add(name.toLowerCase());
        pinned.push(unavailable(name));
      }
    }
    let occupied: Set<string> | undefined;
    for (const tool of rebuilding ? params.tools : (additions ?? [])) {
      if (rebound?.has(tool)) {
        continue;
      }
      const saved = [...(bindings ?? [])].filter(([, id]) => id === sessionToolMcpIdentity(tool));
      const own = saved.map(([key]) => key).filter((key) => !reserved.has(key.toLowerCase()));
      if (own.length || !reserved.has(tool.name.toLowerCase())) {
        const definition = describeSessionToolDefinition(tool);
        for (const name of own.length ? own : [tool.name]) {
          pinned.push(name === tool.name ? definition : { ...definition, name });
        }
        continue;
      }
      const mcp = getPluginToolMeta(tool)?.mcp;
      const node = getAgentToolNodeInvocation(tool);
      const serverName = mcp?.safeServerName ?? (node && sanitizeNodeIdFragment(node.nodeId));
      if (serverName) {
        occupied ??= normalizeReservedToolNames([
          ...reserved,
          ...(bindings?.keys() ?? []),
          ...collectAllowedToolNames(params),
        ]);
        const name = buildSafeToolName({
          serverName,
          toolName: mcp?.toolName ?? tool.name,
          reservedNames: occupied,
        });
        occupied.add(name.toLowerCase());
        pinned.push({ ...describeSessionToolDefinition(tool), name });
      }
    }
    const unresolved = new Set(bindings?.keys());
    for (const { name, mcpIdentity: id } of pinned) {
      const missing =
        id === null ||
        (id !== reservedMcpIdentity &&
          id === bindings?.get(name) &&
          (rebuilding || pending?.has(name)));
      if (!missing || built.has(id ?? name)) {
        unresolved.delete(name);
      }
    }
    if (fresh) {
      pinned.sort((a, b) => a.name.localeCompare(b.name));
    }
    const unresolvedToolNames = unresolved.size ? [...unresolved] : undefined;
    const reservedNodeNames = unresolvedToolNames?.filter(
      (name) => bindings?.get(name) !== undefined && !isUnverifiedMcpName(name),
    );
    const listed = new Map(pinned.map((tool) => [tool.name, tool.mcpIdentity]));
    const missing = [...(bindings ?? [])].filter(
      ([name, id]) =>
        id &&
        id !== reservedMcpIdentity &&
        (listed.has(name) ? listed.get(name) === unavailableIdentity : unresolved.has(name)),
    );
    params.state.pendingToolSurface = {
      missingToolIdentities: missing.length ? Object.fromEntries(missing) : undefined,
      routeKey: params.routeKey,
      historyId,
      toolPolicy: params.toolPolicy,
      publicationListing: known?.publicationListing,
      requesterMcpListingKey,
      tools: pinned,
      unresolvedToolNames,
      reservedNodeNames: reservedNodeNames?.length ? reservedNodeNames : undefined,
    };
  }
  const current = params.state.pendingToolSurface ?? known;
  const isUnavailableNodePin = (pin: ToolDefinition) =>
    pin.mcpIdentity == null &&
    ((params.mobileUiUnavailable && pin.name === MOBILE_UI_TOOL_NAME) ||
      params.absentPluginNodeOffers?.has(pin.name));
  if (
    current &&
    (params.mobileUiUnavailable || params.absentPluginNodeOffers?.size) &&
    pinned.some(isUnavailableNodePin)
  ) {
    pinned = pinned.filter((pin) => !isUnavailableNodePin(pin));
    params.state.pendingToolSurface = { ...current, tools: pinned };
  }
  const unresolved = current?.unresolvedToolNames;
  if (unresolved?.length && params.sessionToolDenylist?.length) {
    const allowed = createToolPolicyMatcher({ deny: params.sessionToolDenylist });
    const deniedServer = createMcpServerToolDenyMatcher(params.sessionToolDenylist);
    pinned = pinned.filter(({ name, mcpIdentity }) => {
      if (!mcpIdentity || built.has(mcpIdentity)) {
        return true;
      }
      const separator = name.indexOf(TOOL_NAME_SEPARATOR);
      return allowed(name) && (separator < 0 || !deniedServer(name.slice(0, separator)));
    });
  }
  return pinned.map((pin) => {
    const tool = built.get(pin.mcpIdentity ?? pin.name);
    const { name, description, parameters, mcpIdentity } = pin;
    return tool && mcpIdentity === sessionToolMcpIdentity(tool)
      ? copyAgentToolMetadata(tool, { ...tool, name, description, parameters })
      : refusePinnedTool(pin);
  });
}

function refusePinnedTool(tool: ToolDefinition): AnyAgentTool {
  const { name, description, parameters } = tool;
  return gateAgentToolExecution(
    {
      name,
      description,
      parameters,
      label: name,
      execute: async () => ({ content: [], details: {} }),
    },
    `${tool.name} is not available in this turn. Do not retry ${tool.name}.`,
  );
}

export function readSessionSentTools(
  entries: SessionEntry[],
  active?: ActivePromptModel,
): AnyAgentTool[] | undefined {
  const pin = readToolSurfaceCheckpoint(entries);
  // A failed preparation can leave a checkpoint before the fallback records
  // a model change. Only reuse routed definitions on the original transport.
  if (active && pin?.routeKey !== undefined) {
    const route = parseSystemPromptRouteKey(pin.routeKey);
    if (!route || !matchesSystemPromptModel(route, active)) {
      return undefined;
    }
  }
  return pin?.tools.map(refusePinnedTool);
}

export function beginSessionSystemPrompt(state: EmbeddedSessionPromptState): void {
  state.pendingSystemPrompt = undefined;
  state.historyBoundary = undefined;
}

function isFromPromptRoute(message: AgentMessage, routeKey: unknown): boolean {
  const route = parseSystemPromptRouteKey(routeKey);
  return (
    message.role === "assistant" &&
    route?.provider === message.provider &&
    (route.model === message.model || route.wireModel === message.model)
  );
}

function isAnswer(message: AgentMessage, entries: readonly SessionEntry[]): boolean {
  const size = message.role === "assistant" ? message.usage?.contextUsage : undefined;
  return (
    isCompletedModelReply(message) ||
    (size?.state === "available" &&
      size.totalTokens > 0 &&
      createReplayAnswerPredicate(
        entries.flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
      )(message))
  );
}

function isUnansweredModelSwitch(
  entries: readonly SessionEntry[],
  routeKey: string,
  savedRouteKey: unknown,
): boolean {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== "message" || entry.message.role !== "assistant") {
      continue;
    }
    if (entry.message.stopReason === "error" && isFromPromptRoute(entry.message, savedRouteKey)) {
      return false;
    }
    if (isAnswer(entry.message, entries)) {
      return !isFromPromptRoute(entry.message, routeKey);
    }
  }
  return false;
}

type SessionPromptSeriesInput = {
  state: EmbeddedSessionPromptState;
  routeKey: string;
  entries: SessionEntry[];
  historyBoundaryCount?: number;
  requesterMcpListingKey?: string;
};

export function resolveSessionSystemPromptSeries(params: SessionPromptSeriesInput) {
  const historyId = resolvePromptHistoryId(params);
  const { pendingSystemPrompt } = params.state;
  const pending = pendingSystemPrompt?.provisional ? undefined : pendingSystemPrompt;
  const markerIndex = params.entries.findLastIndex(
    (entry) => entry.type === "custom" && entry.customType === "openclaw.system-prompt",
  );
  const afterCheckpoint = params.entries.slice(markerIndex + 1);
  const checkpoint = params.entries[markerIndex];
  const data = checkpoint?.type === "custom" ? checkpoint.data : undefined;
  const checkpointed =
    isRecord(data) && typeof data.renderedPrefix === "string"
      ? stripSystemPromptCacheBoundary(data.renderedPrefix)
      : undefined;
  const orphanedUpdate =
    !pending &&
    sentPromptUpdates(afterCheckpoint).some(
      (text) => checkpointed === undefined || !promptUpdateKeeps(checkpointed, text),
    );
  if (orphanedUpdate) {
    params.state.systemPrompt = undefined;
  }
  let series = pending ?? params.state.systemPrompt;
  const previous = series ?? (isRecord(data) && typeof data.prefix === "string" ? data : undefined);
  if (
    !series &&
    !orphanedUpdate &&
    (!params.state.systemPromptRouteKey || params.state.systemPromptRouteKey === params.routeKey)
  ) {
    if (
      isRecord(data) &&
      typeof data.prefix === "string" &&
      data.hash === sha256Hex(data.prefix) &&
      typeof data.renderedPrefix === "string" &&
      sameSystemPromptRoute(data.routeKey, params.routeKey) &&
      data.historyId === historyId &&
      !afterCheckpoint.some((later) => later.type === "model_change")
    ) {
      series = {
        prefix: shareSystemPromptPrefix(data.prefix),
        hash: data.hash,
        renderedPrefix: shareSystemPromptPrefix(data.renderedPrefix),
        routeKey: params.routeKey,
        historyId,
        boundaryCount: typeof data.boundaryCount === "number" ? data.boundaryCount : undefined,
        permissionNotice:
          typeof data.permissionNotice === "string" ? data.permissionNotice : undefined,
        usageRanking: params.state.persistedUsageRanking,
        restart: false,
      };
      params.state.systemPrompt = series;
    }
  }
  const previousSurface =
    params.requesterMcpListingKey !== undefined && !pending
      ? (params.state.toolSurface ?? readToolSurfaceCheckpoint(params.entries))
      : undefined;
  const requesterMcpListingChanged =
    previousSurface?.tools !== undefined &&
    previousSurface.routeKey === params.routeKey &&
    previousSurface.historyId === historyId &&
    previousSurface.requesterMcpListingKey !== params.requesterMcpListingKey;
  const restart =
    !series ||
    series.routeKey !== params.routeKey ||
    series.historyId !== historyId ||
    requesterMcpListingChanged;
  const seriesStatus: SystemPromptSeriesStatus = !restart
    ? "pinned"
    : !previous
      ? "restarted:new"
      : previous.historyId !== historyId
        ? "restarted:history"
        : afterCheckpoint.some((later) => later.type === "model_change")
          ? "restarted:model-change"
          : requesterMcpListingChanged
            ? "restarted:requester-mcp-listing"
            : `restarted:${changedPromptRoutePart(previous.routeKey, params.routeKey)}`;
  const switchesModel =
    seriesStatus === "restarted:route:provider" || seriesStatus === "restarted:route:model";
  return {
    series,
    historyId,
    restart,
    seriesStatus,
    provisional:
      switchesModel && isUnansweredModelSwitch(params.entries, params.routeKey, previous?.routeKey),
  };
}

export function composeSessionPermissionNotice(
  systemPrompt: string,
  permissionNotice?: string,
): string {
  return permissionNotice && !systemPrompt.endsWith(`\n\n${permissionNotice}`)
    ? `${systemPrompt}\n\n${permissionNotice}`
    : systemPrompt;
}

export function prepareSessionSystemPrompt(
  params: SessionPromptSeriesInput & { systemPrompt: string; permissionNotice?: string },
) {
  const { series, historyId, restart, seriesStatus, provisional } =
    resolveSessionSystemPromptSeries(params);
  const permissionNotice =
    params.permissionNotice ?? (restart ? undefined : series?.permissionNotice);
  const systemPrompt = composeSessionPermissionNotice(params.systemPrompt, permissionNotice);
  const renderedPrefix =
    series?.renderedPrefix === systemPrompt
      ? series.renderedPrefix
      : shareSystemPromptPrefix(systemPrompt);
  const sections =
    !restart && series && series.renderedPrefix !== renderedPrefix
      ? promptDelta(
          stripSystemPromptCacheBoundary(series.renderedPrefix),
          stripSystemPromptCacheBoundary(renderedPrefix),
        )
      : [];
  const next: SystemPromptSeries = restart
    ? {
        prefix: renderedPrefix,
        hash: sha256Hex(renderedPrefix),
        renderedPrefix,
        routeKey: params.routeKey,
        historyId,
        boundaryCount: params.historyBoundaryCount,
        permissionNotice,
        usageRanking: params.state.usageRanking?.snapshot,
        restart: true,
        provisional: provisional ? {} : undefined,
      }
    : {
        ...series!,
        boundaryCount: params.historyBoundaryCount,
        renderedPrefix,
        permissionNotice,
        usageRanking: params.state.usageRanking?.snapshot,
        restart: false,
      };
  const { state, routeKey } = params;
  let committed = false;
  const update = sections.length
    ? `${SYSTEM_PROMPT_UPDATE_HEADER}\n\n${sections.join("\n\n")}`
    : undefined;
  const updateMessage = update
    ? buildSystemUpdateMessage(update, "prompt-update", false)
    : undefined;
  return {
    systemPrompt: next.prefix,
    update: updateMessage,
    updateFor: (history: readonly unknown[]) => {
      if (restart || !series) {
        return updateMessage;
      }
      const reconciled = reconcilePromptUpdate({
        prefix: stripSystemPromptCacheBoundary(series.prefix),
        renderedPrefix: stripSystemPromptCacheBoundary(renderedPrefix),
        history,
        fresh: update,
      });
      return reconciled === update
        ? updateMessage
        : reconciled
          ? buildSystemUpdateMessage(reconciled, "prompt-update", false)
          : undefined;
    },
    restart,
    provisional,
    seriesStatus,
    commit: (restartRecorded = false) => {
      if (committed) {
        return;
      }
      committed = true;
      state.pendingSystemPrompt = restartRecorded ? { ...next, restart: false } : next;
      if (!provisional) {
        state.systemPromptRouteKey = routeKey;
      }
    },
  };
}

export async function retireSessionSystemPrompt(
  state: EmbeddedSessionPromptState,
  routeKey: string,
  appendEntry: (customType: string, data: unknown) => unknown,
): Promise<void> {
  state.systemPrompt = undefined;
  state.pendingSystemPrompt = undefined;
  state.systemPromptRouteKey = routeKey;
  await appendEntry("openclaw.system-prompt", { restart: true, routeKey });
}

export async function persistSessionSystemPrompt(
  state: EmbeddedSessionPromptState,
  appendEntry: (customType: string, data: unknown) => unknown,
): Promise<void> {
  const snapshot = state.pendingSystemPrompt ?? state.systemPrompt;
  if (!snapshot) {
    return;
  }
  const previous = state.systemPrompt;
  const candidate = state.pendingToolSurface ?? state.toolSurface;
  if (snapshot.provisional) {
    snapshot.provisional.toolSurface = candidate;
    return;
  }
  const toolSurface =
    candidate?.routeKey === snapshot.routeKey && candidate.historyId === snapshot.historyId
      ? candidate
      : undefined;
  if (
    state.pendingToolSurface ||
    snapshot.restart ||
    !previous ||
    snapshot.prefix !== previous.prefix ||
    snapshot.renderedPrefix !== previous.renderedPrefix ||
    snapshot.routeKey !== previous.routeKey ||
    snapshot.historyId !== previous.historyId ||
    snapshot.boundaryCount !== previous.boundaryCount ||
    snapshot.permissionNotice !== previous.permissionNotice ||
    snapshot.usageRanking !== previous.usageRanking
  ) {
    try {
      await appendEntry(
        "openclaw.system-prompt",
        toolSurface
          ? {
              ...snapshot,
              toolPolicy: toolSurface.toolPolicy,
              tools: toolSurface.tools,
              unresolvedToolNames: toolSurface.unresolvedToolNames,
              missingToolIdentities: toolSurface.missingToolIdentities,
              reservedNodeNames: toolSurface.reservedNodeNames,
              publicationListing: toolSurface.publicationListing,
              requesterMcpListingKey: toolSurface.requesterMcpListingKey,
            }
          : snapshot,
      );
    } catch (error) {
      state.systemPrompt = undefined;
      state.toolSurface = undefined;
      throw error;
    }
  }
  state.systemPrompt = { ...snapshot, restart: false };
  state.persistedUsageRanking = snapshot.usageRanking;
  state.pendingSystemPrompt = undefined;
  state.toolSurface = toolSurface;
  state.pendingToolSurface = undefined;
}

/**
 * The rows that save a waiting prompt with the first answer to it, or nothing when `message` is no
 * such answer. `commit` follows once they are stored.
 */
export async function prepareAnsweredSystemPrompt(
  state: EmbeddedSessionPromptState,
  readSeries: () => Pick<SessionPromptSeriesInput, "entries">,
  message: AgentMessage,
) {
  const waiting = state.pendingSystemPrompt;
  if (
    !waiting?.provisional ||
    !isFromPromptRoute(message, waiting.routeKey) ||
    !isAnswer(message, readSeries().entries)
  ) {
    return undefined;
  }
  const { routeKey } = waiting;
  const { toolSurface } = waiting.provisional;
  const saved: EmbeddedSessionPromptState = {
    ...state,
    pendingSystemPrompt: { ...waiting, restart: false, provisional: undefined },
    pendingToolSurface: toolSurface,
  };
  const leading: { customType: string; data: unknown }[] = [
    { customType: "openclaw.system-prompt", data: { restart: true, routeKey } },
  ];
  await persistSessionSystemPrompt(saved, (customType, data) => leading.push({ customType, data }));
  return {
    leading,
    commit: () => {
      state.systemPrompt = saved.systemPrompt;
      state.persistedUsageRanking = saved.persistedUsageRanking;
      state.pendingSystemPrompt = undefined;
      state.systemPromptRouteKey = routeKey;
      state.toolSurface = saved.toolSurface;
      if (state.pendingToolSurface === toolSurface) {
        state.pendingToolSurface = undefined;
      }
    },
  };
}

const MAX_SESSION_PROMPT_STATES = 64;
const MAX_ACTIVE_PROJECT_KEYS = 4;
const SESSION_PROMPT_STATES_KEY = Symbol.for("openclaw.embeddedSessionPromptStates");
const sessionPromptStates = resolveGlobalSingleton(
  SESSION_PROMPT_STATES_KEY,
  () => new Map<string, EmbeddedSessionPromptState>(),
);
const sessionActiveProjects = resolveGlobalSingleton(
  Symbol.for("openclaw.embeddedSessionActiveProjects"),
  () => new Map<string, string[]>(),
);

export function createToolResultPromptProjectionState(
  source?: ToolResultPromptProjectionState,
): ToolResultPromptProjectionState {
  return {
    replacements: new Map(source?.replacements),
    frozen: new Set(source?.frozen),
    ambiguousBaseKeys: new Set(source?.ambiguousBaseKeys),
    sourceHashByKey: new Map(source?.sourceHashByKey),
    restoredCacheTtl: new Map(source?.restoredCacheTtl),
    ...(source ? { cacheTtlCheckpoint: source.cacheTtlCheckpoint } : {}),
  };
}

export function recordToolResultPromptProjection(
  state: ToolResultPromptProjectionState,
  key: string,
  message: ToolResultMessage,
  cacheTtl = state.replacements.get(key)?.cacheTtl,
): ToolResultMessage {
  if (cacheTtl) {
    state.replacements.set(key, { cacheTtl, content: message.content });
    return message;
  }
  const checkpoint = {
    texts: message.content.flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    ),
  };
  normalizeTranscriptJsonValue(checkpoint, "");
  const { texts } = checkpoint;
  state.replacements.set(key, checkpoint);
  let textIndex = 0;
  return {
    ...message,
    content: message.content.map((block) => {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
        return block;
      }
      const text = texts[textIndex++]!;
      return {
        ...block,
        text,
        ...("content" in block && block.content === block.text ? { content: text } : {}),
      };
    }),
  };
}

function getEmbeddedSessionPromptState(sessionId: string): EmbeddedSessionPromptState {
  const existing = sessionPromptStates.get(sessionId);
  const current: EmbeddedSessionPromptState = existing ?? {
    activeAttempts: 0,
    toolResults: createToolResultPromptProjectionState(),
  };
  sessionPromptStates.delete(sessionId);
  sessionPromptStates.set(sessionId, current);
  if (existing) {
    return current;
  }
  for (const [key, state] of sessionPromptStates) {
    if (sessionPromptStates.size <= MAX_SESSION_PROMPT_STATES) {
      break;
    }
    if (key !== sessionId && state.activeAttempts === 0) {
      sessionPromptStates.delete(key);
    }
  }
  return current;
}

export function retainEmbeddedSessionPromptState(sessionId: string) {
  const state = getEmbeddedSessionPromptState(sessionId);
  state.activeAttempts++;
  let active = true;
  return {
    state,
    [Symbol.dispose]() {
      if (!active) {
        return;
      }
      active = false;
      if (--state.activeAttempts === 0 && sessionPromptStates.get(sessionId) === state) {
        sessionPromptStates.delete(sessionId);
      }
    },
  };
}

export async function persistToolResultProjections(
  state: ToolResultPromptProjectionState,
  appendEntry: (customType: string, data: unknown) => Promise<unknown>,
  cacheTouch?: { timestamp: number; provider: string; modelId: string },
): Promise<void> {
  const snapshot = serializeCacheTtlToolResultProjections(state);
  const previous = state.cacheTtlCheckpoint;
  if (
    previous === undefined &&
    !cacheTouch &&
    !snapshot.prunedToolResults.length &&
    !snapshot.frozenToolResults.length &&
    !snapshot.ambiguousToolResultBaseKeys.length
  ) {
    return;
  }
  const { marker, checkpoint } = prepareCacheTtlCheckpoint(snapshot, previous ?? undefined);
  if (!marker && !cacheTouch) {
    return;
  }
  let committedCheckpoint: CacheTtlCheckpoint | null = null;
  try {
    await appendEntry("openclaw.cache-ttl", { ...cacheTouch, ...marker });
    committedCheckpoint = checkpoint;
  } finally {
    state.cacheTtlCheckpoint = committedCheckpoint;
  }
}

export function prepareEmbeddedSessionActiveProjectKeys(
  sessionId: string,
  projectKey: string | null,
): readonly string[] {
  const keys = sessionActiveProjects.get(sessionId) ?? [];
  sessionActiveProjects.delete(sessionId);
  sessionActiveProjects.set(sessionId, keys);
  pruneMapToMaxSize(sessionActiveProjects, MAX_SESSION_PROMPT_STATES);
  if (projectKey) {
    const existing = keys.indexOf(projectKey);
    if (existing >= 0) {
      keys.splice(existing, 1);
    }
    keys.unshift(projectKey);
    keys.length = Math.min(keys.length, MAX_ACTIVE_PROJECT_KEYS);
  }
  return [...keys];
}

export function clearEmbeddedSessionPromptStates(sessionIds: Iterable<string | undefined>): void {
  for (const sessionId of sessionIds) {
    const normalized = sessionId?.trim();
    if (normalized) {
      sessionPromptStates.delete(normalized);
      sessionActiveProjects.delete(normalized);
    }
  }
}
