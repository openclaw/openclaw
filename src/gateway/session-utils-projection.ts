import { isDeepStrictEqual } from "node:util";
import {
  asNonNegativeFiniteNumber,
  asPositiveFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import { resolveCurrentSessionAgentRuntimeMetadata } from "../agents/agent-runtime-metadata.js";
import { findModelCatalogEntry } from "../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../agents/model-catalog-view.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { resolveSessionModelIdentityRef } from "../agents/session-model-ref.js";
import { buildSubagentSessionListReadIndex } from "../agents/subagents/registry/subagent-registry-read.js";
import { captureRuntimeStateEnvironment } from "../config/paths.js";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { iterateProjectedAgentRunSessionKeys } from "../infra/agent-run-projection.js";
import {
  buildProjectedAgentRunIndex,
  type ProjectedAgentRunIndex,
} from "../infra/agent-run-registry.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { getOrCreateWeakOwnerMap } from "../shared/weak-owner-map.js";
import {
  resolveSessionProjectedAutoRuntime,
  type SessionRuntimeResolution,
} from "./session-runtime-resolution.js";
import type { SessionTranscriptUsageSnapshot } from "./session-transcript-derived-readers.js";
import {
  createSessionRowModelCacheKey,
  type SessionActorProfileIdentity,
  type SessionListRowContext,
} from "./session-utils-contracts.js";
import { resolveEstimatedSessionCostUsd, type SessionChildLink } from "./session-utils-core.js";
import { resolveWorkerPlacementModelRuntime } from "./worker-environments/placement-session-runtime.js";

export function buildSessionListRowMetadataContext(params: {
  now: number;
  modelCostPricing?: SessionListRowContext["modelCostPricing"];
  sessionKeys?: readonly string[];
  subagentRuns?: SessionListRowContext["subagentRuns"];
  projectedAgentRuns?: ProjectedAgentRunIndex;
  projectedSubagentActivity?: ReadonlySet<string>;
  userProfileIdentityById?: Map<string, SessionActorProfileIdentity | undefined>;
}): SessionListRowContext & {
  projectedAgentRuns: ProjectedAgentRunIndex;
  projectedSubagentActivity: ReadonlySet<string>;
} {
  const subagentRuns =
    params.subagentRuns ?? buildSubagentSessionListReadIndex(params.now, params.sessionKeys);
  const projectedAgentRuns = params.projectedAgentRuns ?? buildProjectedAgentRunIndex();
  const catalogEntries = new WeakMap<
    ModelCatalogEntry[],
    Map<string, ModelCatalogEntry | undefined>
  >();
  const runtimeEntries = new WeakMap<
    readonly ModelCatalogEntry[],
    Map<string, ReturnType<typeof selectModelCatalogRuntimeEntry>>
  >();
  return {
    subagentRuns,
    projectedAgentRuns,
    projectedSubagentActivity:
      params.projectedSubagentActivity ??
      buildProjectedSubagentActivity(subagentRuns, projectedAgentRuns),
    subagentRunsByChildSessionKey: subagentRuns.runsByChildSessionKey,
    configuredDefaultModelByAgent: new Map(),
    thinkingFactsByModelRef: new Map(),
    findModelCatalogEntry: (catalog, query) => {
      const entries = getOrCreateWeakOwnerMap(catalogEntries, catalog);
      const key = createSessionRowModelCacheKey(query.provider, query.modelId);
      if (!entries.has(key)) {
        entries.set(key, findModelCatalogEntry(catalog, query));
      }
      return entries.get(key);
    },
    selectModelCatalogRuntimeEntry: (selection) => {
      const entries = getOrCreateWeakOwnerMap(runtimeEntries, selection.routeVariants);
      const key = `${selection.runtimeId}\0${selection.allowApiFallback !== false}\0${createSessionRowModelCacheKey(selection.entry.provider, selection.entry.id)}`;
      let selected = entries.get(key);
      if (!selected) {
        selected = selectModelCatalogRuntimeEntry(selection);
        entries.set(key, selected);
      }
      return selected;
    },
    displayModelIdentityByKey: new Map(),
    modelCostPricing: params.modelCostPricing,
    userProfileIdentityById: params.userProfileIdentityById ?? new Map(),
  };
}

/** Prepare follow-up ancestor membership with the indexes, outside per-row presentation. */
export function buildProjectedSubagentActivity(
  subagentRuns: SessionListRowContext["subagentRuns"],
  projectedAgentRuns: ProjectedAgentRunIndex,
): ReadonlySet<string> {
  const active = new Set<string>();
  for (const key of iterateProjectedAgentRunSessionKeys(projectedAgentRuns)) {
    const run = subagentRuns.latestRunsByChildSessionKey.get(key);
    if (!run) {
      continue;
    }
    let requester = run.requesterSessionKey;
    while (requester && !active.has(requester)) {
      active.add(requester);
      requester =
        subagentRuns.latestRunsByChildSessionKey.get(requester)?.requesterSessionKey ?? "";
    }
  }
  return active;
}

/** Child presentation needs live ownership and sharing facts, never the child's stored payload. */
export function projectSessionRowChildLinks(
  links: readonly SessionChildLink[] | undefined,
  previous?: readonly ProjectedSessionRowChildLink[],
) {
  return links?.map((link, index) => {
    const retained = previous?.[index];
    if (retained && sameSessionRowChildLink(link, retained)) {
      return retained;
    }
    const { key, entry, agentId, storePath } = link;
    return {
      key,
      agentId,
      storePath,
      parsedKey: parseAgentSessionKey(key),
      entry: projectChildLinkEntry(entry),
    };
  });
}

function projectChildLinkEntry(entry: SessionEntry) {
  return {
    sessionId: entry.sessionId,
    lifecycleRevision: entry.lifecycleRevision,
    updatedAt: entry.updatedAt,
    archivedAt: entry.archivedAt,
    status: entry.status,
    startedAt: entry.startedAt,
    endedAt: entry.endedAt,
    spawnedBy: entry.spawnedBy,
    parentSessionKey: entry.parentSessionKey,
    sidebarRoot: entry.sidebarRoot,
    createdActor: entry.createdActor,
    visibility: entry.visibility,
    incognito: entry.incognito,
  };
}

type ChildLinkEntry = ReturnType<typeof projectChildLinkEntry>;
type ProjectedSessionRowChildLink = Omit<SessionChildLink, "entry"> & {
  parsedKey: ReturnType<typeof parseAgentSessionKey>;
  entry: ChildLinkEntry;
};
const emptyChildLink = projectChildLinkEntry({ sessionId: "", updatedAt: 0 });
// SAFETY: The compact producer emits the same keys even for absent facts.
const childLinkFields = Object.keys(emptyChildLink) as (keyof ChildLinkEntry)[];

export function sameSessionRowChildLinkEntry(
  before: ChildLinkEntry | SessionEntry,
  after: ChildLinkEntry | SessionEntry,
) {
  if (before === after) {
    return true;
  }
  for (const field of childLinkFields) {
    if (
      !Object.is(before[field], after[field]) &&
      (field !== "createdActor" || !isDeepStrictEqual(before[field], after[field]))
    ) {
      return false;
    }
  }
  return true;
}

function sameSessionRowChildLink(link: SessionChildLink, previous: ProjectedSessionRowChildLink) {
  return (
    link.key === previous.key &&
    link.agentId === previous.agentId &&
    link.storePath === previous.storePath &&
    sameSessionRowChildLinkEntry(link.entry, previous.entry)
  );
}

/** The compact producer includes absent fields; compare its whole shape without retaining child entries. */
export function reuseSessionRowChildLinks(
  links: readonly SessionChildLink[],
  previous: readonly ProjectedSessionRowChildLink[] | undefined,
) {
  return previous?.length === links.length &&
    links.every((link, index) => sameSessionRowChildLink(link, previous[index]!))
    ? previous
    : links;
}

export function resolveTranscriptUsageFallbacks(params: {
  cfg: OpenClawConfig;
  key: string;
  entry?: SessionEntry;
  storePath: string;
  freshTotalTokens?: number;
  fallbackModelRefs: readonly (string | undefined)[];
  allowPluginNormalization?: boolean;
  rowContext?: SessionListRowContext;
  agentId: string;
  storeAgentId?: string;
  transcriptUsage?: SessionTranscriptUsageSnapshot | null;
}): Map<
  string | undefined,
  {
    estimatedCostUsd?: number;
    totalTokens?: number;
    totalTokensFresh?: boolean;
    usageReport?: SessionEntry["usageReport"];
  } | null
> {
  const { entry, agentId } = params;
  const fallbacks: ReturnType<typeof resolveTranscriptUsageFallbacks> = new Map();
  const snapshot = params.transcriptUsage;
  for (const fallbackModelRef of new Set(params.fallbackModelRefs)) {
    fallbacks.set(fallbackModelRef, null);
    if (!entry?.sessionId || !snapshot) {
      continue;
    }
    const resolvedModel = resolveSessionModelIdentityRef(
      params.cfg,
      entry,
      agentId,
      fallbackModelRef,
      { allowPluginNormalization: params.allowPluginNormalization },
    );
    if (!resolvedModel) {
      continue;
    }
    if (
      params.freshTotalTokens !== undefined &&
      resolveEstimatedSessionCostUsd({
        provider: resolvedModel.provider,
        model: resolvedModel.model,
        entry,
        rowContext: params.rowContext,
      }) !== undefined
    ) {
      continue;
    }
    const estimatedCostUsd = resolveEstimatedSessionCostUsd({
      provider: snapshot.modelProvider ?? resolvedModel.provider,
      model: snapshot.model ?? resolvedModel.model,
      explicitCostUsd: snapshot.costUsd,
      entry: snapshot,
      rowContext: params.rowContext,
    });
    fallbacks.set(fallbackModelRef, {
      usageReport: snapshot.usageReport,
      totalTokens:
        snapshot.usageReport?.state === "available"
          ? asNonNegativeFiniteNumber(snapshot.totalTokens)
          : asPositiveFiniteNumber(snapshot.totalTokens),
      totalTokensFresh: snapshot.totalTokensFresh === true,
      estimatedCostUsd,
    });
  }
  return fallbacks;
}

/** Runtime ownership is independent of whether the model itself can change. */
export function resolveGatewaySessionRuntimeSelectionLocked(
  entry: Pick<SessionEntry, "modelSelectionLocked"> | undefined,
  acpMeta: SessionEntry["acp"],
): boolean {
  return entry?.modelSelectionLocked === true || acpMeta != null;
}

export function resolveGatewaySessionRuntimeProjection(params: {
  cfg: OpenClawConfig;
  provider: string;
  model: string;
  agentId: string;
  sessionKey: string;
  entry?: SessionEntry;
  preparedAcpMeta?: SessionEntry["acp"] | null;
  rowContext?: SessionListRowContext;
  metadataSnapshot?: PluginMetadataSnapshot | null;
  runtimeResolution?: SessionRuntimeResolution;
}) {
  const { entry, runtimeResolution } = params;
  const acpMeta = params.preparedAcpMeta ?? undefined;
  let agentRuntime =
    runtimeResolution?.metadata(params) ??
    resolveCurrentSessionAgentRuntimeMetadata({
      cfg: params.cfg,
      agentScope: { kind: "prepared", agentId: params.agentId },
      provider: params.provider,
      model: params.model,
      sessionKey: params.sessionKey,
      sessionEntry: params.entry,
      acpRuntime: acpMeta != null,
      acpBackend: acpMeta?.backend,
    });
  const configuredRuntime = agentRuntime.id;
  let embeddedAutoRuntime: string | undefined;
  if (configuredRuntime === "auto" && entry) {
    agentRuntime = {
      ...agentRuntime,
      id: resolveWorkerPlacementModelRuntime({
        ...params,
        entry,
        resolveEmbeddedRuntime: () =>
          (embeddedAutoRuntime =
            runtimeResolution?.effective(params) ?? resolveSessionProjectedAutoRuntime(params)),
        preparedEnvironment: params.rowContext
          ? (params.rowContext.workerPlacementEnvironment ??= captureRuntimeStateEnvironment())
          : undefined,
        readPreparedAuthStore: runtimeResolution?.readAuthStore,
      }),
    };
  }
  return {
    acpMeta,
    agentRuntime,
    configuredRuntime,
    embeddedAutoRuntime,
    runtimeSelectionLocked: resolveGatewaySessionRuntimeSelectionLocked(entry, acpMeta),
  };
}
