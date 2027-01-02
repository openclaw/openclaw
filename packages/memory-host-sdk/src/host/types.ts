import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
export type MemorySource = "memory" | "sessions";

export type MemoryOriginClass = "owner" | "agent" | "untrusted" | "system";

export type MemorySessionKind = "interactive" | "cron" | "heartbeat" | "subagent" | "unknown";

export type MemoryExtraPath =
  | string
  | {
      path: string;
      pattern?: string;
      evergreen?: boolean;
    };

export type MemoryEntryProvenance = {
  originClass: MemoryOriginClass;
  sessionKind: MemorySessionKind;
  observedAt: number;
  supersedesKey?: string;
};

export type MemorySearchResult = {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  vectorScore?: number;
  textScore?: number;
  snippet: string;
  source: MemorySource;
  importance?: number;
  triggers?: string;
  projectKey?: string;
  /** @deprecated Use provenance.originClass. This field is not authoritative for automatic injection. */
  originClass?: string;
  citation?: string;
  provenance?: MemoryEntryProvenance;
};

export type MemoryCliSearchResult = {
  results: MemorySearchResult[];
  stale?: true;
  warning?: string;
  action?: string;
};

export type MemorySearchResponse = MemoryCliSearchResult & {
  agentId: string;
  provider: string;
  searchMode: "hybrid" | "fts-only";
};

export type MemoryCliSearchOutcome =
  | MemoryCliSearchResult
  | { agentId: string; status: "disabled" }
  | { agentId: string; status: "failed"; error: string };

function isMemoryOriginEligibleForAutomaticInjection(
  originClass: unknown,
): originClass is "owner" | "agent" {
  return originClass === "owner" || originClass === "agent";
}

export function isAutomaticMemoryEntryEligible(
  entry: Pick<MemorySearchResult, "provenance">,
): boolean {
  return isMemoryOriginEligibleForAutomaticInjection(entry.provenance?.originClass);
}

export type MemoryEmbeddingProbeResult = {
  ok: boolean;
  error?: string;
  checked?: boolean;
  cached?: boolean;
  checkedAtMs?: number;
  cacheExpiresAtMs?: number;
};

export type MemorySyncProgressUpdate = {
  completed: number;
  total: number;
  label?: string;
};

export type MemorySessionSyncTarget = {
  agentId?: string;
  sessionId: string;
  sessionKey?: string;
};

export type MemorySyncParams = {
  reason?: string;
  force?: boolean;
  sessions?: MemorySessionSyncTarget[];
  archiveFiles?: string[];
  progress?: (update: MemorySyncProgressUpdate) => void;
};

export type MemorySearchRuntimeDebug = {
  backend: "builtin";
  configuredMode?: string;
  effectiveMode?: string;
  fallback?: string;
  embeddingBootstrap?: {
    ok: false;
    provider: string;
    reason: string;
    degradedTo: "keyword-only";
  };
};

type MemoryReadSuccessResult = {
  status: "ok";
  text: string;
  path: string;
  truncated?: boolean;
  from?: number;
  lines?: number;
  nextFrom?: number;
};

type MemoryReadNotFoundResult = {
  status: "not_found";
  text: "";
  path: string;
  truncated?: never;
  from?: never;
  lines?: never;
  nextFrom?: never;
};

export type MemoryReadResult = MemoryReadSuccessResult | MemoryReadNotFoundResult;

export type LegacyMemoryReadResult = Omit<MemoryReadSuccessResult, "status"> & {
  status?: never;
};

export type MemoryVectorIndexState =
  | { state: "empty" }
  | { state: "complete" }
  | { state: "incomplete" }
  | { state: "unverified" };

export type MemoryProviderStatus = {
  backend: "builtin";
  provider: string;
  model?: string;
  requestedProvider?: string;
  files?: number;
  chunks?: number;
  dirty?: boolean;
  lastSyncError?: string;
  workspaceDir?: string;
  dbPath?: string;
  storage?: {
    databaseBytes: number;
    walBytes: number;
    reusableBytes: number;
    embeddingCacheBytes: number;
    embeddingCacheEntries: number;
  };
  extraPaths?: MemoryExtraPath[];
  sources?: MemorySource[];
  sourceCounts?: Array<{
    source: MemorySource;
    files: number;
    chunks: number;
    chunkBytes?: number;
    eligible?: number | null;
    issues?: string[];
  }>;
  cache?: { enabled: boolean; entries?: number; maxEntries?: number };
  fts?: { enabled: boolean; available: boolean; error?: string };
  fallback?: { from: string; reason?: string };
  vector?: {
    enabled: boolean;
    index?: MemoryVectorIndexState;
    storeAvailable?: boolean;
    semanticAvailable?: boolean;
    available?: boolean;
    extensionPath?: string;
    loadError?: string;
    dims?: number;
  };
  batch?: {
    enabled: boolean;
    failures: number;
    limit: number;
    wait: boolean;
    concurrency: number;
    pollIntervalMs: number;
    timeoutMs: number;
    lastError?: string;
    lastProvider?: string;
  };
  custom?: Record<string, unknown>;
};

export type MemoryIndexIdentityState =
  | { status: "valid" }
  | {
      status: "missing";
      reason: string;
      code: "metadata_missing";
      owner: "openclaw";
    }
  | ({ status: "mismatched"; reason: string } & (
      | {
          code:
            | "provenance_version"
            | "chunking_version"
            | "embedding_input_format"
            | "embedding_weights";
          owner: "openclaw";
          chunkingVersionOnly?: boolean;
          lexicalCompatible?: boolean;
        }
      | {
          code:
            | "model"
            | "provider"
            | "provider_settings"
            | "sources"
            | "scope"
            | "chunking"
            | "vector_dims"
            | "fts_tokenizer";
          owner: "configuration";
          scopeOnly?: boolean;
        }
    ));

export type MemoryIndexIdentityDiagnostic = Exclude<MemoryIndexIdentityState, { status: "valid" }>;

export function resolveMemoryIndexIdentityReason(
  status: Pick<MemoryProviderStatus, "custom">,
): string | undefined {
  const identity = asNullableRecord(status.custom?.indexIdentity);
  if (identity?.status !== "mismatched" && identity?.status !== "missing") {
    return undefined;
  }
  const reason = typeof identity.reason === "string" ? identity.reason.trim() : "";
  return reason || "memory index identity is missing or mismatched";
}

export function resolveMemoryIndexIdentityDiagnostic(
  status: Pick<MemoryProviderStatus, "custom">,
): MemoryIndexIdentityDiagnostic | undefined {
  const identity = asNullableRecord(status.custom?.indexIdentity);
  const reason = typeof identity?.reason === "string" ? identity.reason.trim() : "";
  if (!identity || !reason) {
    return undefined;
  }
  if (
    identity.status === "missing" &&
    identity.code === "metadata_missing" &&
    identity.owner === "openclaw"
  ) {
    return { status: "missing", reason, code: "metadata_missing", owner: "openclaw" };
  }
  if (identity.status !== "mismatched") {
    return undefined;
  }
  if (
    identity.owner === "openclaw" &&
    (identity.code === "provenance_version" ||
      identity.code === "chunking_version" ||
      identity.code === "embedding_input_format" ||
      identity.code === "embedding_weights")
  ) {
    return {
      status: "mismatched",
      reason,
      code: identity.code,
      owner: "openclaw",
      ...(identity.code === "chunking_version" &&
      identity.chunkingVersionOnly === true &&
      identity.versionOrder !== "newer"
        ? { chunkingVersionOnly: true }
        : {}),
      ...(identity.code === "embedding_input_format" &&
      identity.lexicalCompatible === true &&
      identity.versionOrder !== "newer"
        ? { lexicalCompatible: true }
        : {}),
    };
  }
  if (
    identity.owner === "configuration" &&
    (identity.code === "model" ||
      identity.code === "provider" ||
      identity.code === "provider_settings" ||
      identity.code === "sources" ||
      identity.code === "scope" ||
      identity.code === "chunking" ||
      identity.code === "vector_dims" ||
      identity.code === "fts_tokenizer")
  ) {
    return {
      status: "mismatched",
      reason,
      code: identity.code,
      owner: "configuration",
      ...(identity.code === "scope" && identity.scopeOnly === true ? { scopeOnly: true } : {}),
    };
  }
  return undefined;
}

const EMBEDDING_REBUILD_COST_DISCLOSURE =
  "Rebuilding may call the configured embedding provider and can incur provider cost.";

export function formatMemoryIndexRebuildGuidance(
  status: Partial<Pick<MemoryProviderStatus, "provider" | "requestedProvider">>,
  agentId?: string,
): string {
  const command = `openclaw memory status --index${agentId?.trim() ? ` --agent ${agentId.trim()}` : ""}`;
  const configuredProvider = status.requestedProvider?.trim() || status.provider?.trim();
  const disclosure =
    configuredProvider === "none"
      ? "Rebuilding uses keyword indexing only and does not call an embedding provider."
      : EMBEDDING_REBUILD_COST_DISCLOSURE;
  return `${command}. If this Gateway is running, it must be stopped first and started again afterward. ${disclosure}`;
}

export function resolveMemoryIndexSearchDiagnostic(
  diagnostic: MemoryIndexIdentityDiagnostic,
  status: Partial<
    Pick<MemoryProviderStatus, "provider" | "requestedProvider" | "lastSyncError" | "custom">
  >,
  agentId?: string,
) {
  const repairFailure = diagnostic.owner === "openclaw" && status.lastSyncError?.trim();
  const newerIndex =
    diagnostic.owner === "openclaw" &&
    diagnostic.status === "mismatched" &&
    asNullableRecord(status.custom?.indexIdentity)?.versionOrder === "newer";
  if (repairFailure && !newerIndex) {
    const guidance = {
      warning: `Memory index repair failed: ${repairFailure}. The existing index was left unchanged.`,
      action: `Run: openclaw memory status --deep${agentId?.trim() ? ` --agent ${agentId.trim()}` : ""}. Resolve the reported sync failure before retrying the search.`,
    };
    return {
      error: repairFailure,
      ...guidance,
      staleness: { stale: true as const, ...guidance },
    };
  }
  const cause =
    diagnostic.owner === "configuration"
      ? `the current memory configuration no longer matches the index (${diagnostic.reason})`
      : diagnostic.code === "metadata_missing"
        ? `the memory index metadata is missing (${diagnostic.reason}); no configuration change is needed`
        : newerIndex
          ? diagnostic.reason
          : `this OpenClaw version changed the memory index format (${diagnostic.reason}); no configuration change is needed`;
  const guidance = formatMemoryIndexRebuildGuidance(status, agentId);
  const priorFailure = repairFailure ? ` Previous memory sync failed: ${repairFailure}.` : "";
  const pendingRebuild =
    diagnostic.owner === "configuration" && diagnostic.scopeOnly
      ? " A rebuild is pending. After a Gateway restart, the next memory search triggers it."
      : "";
  return {
    error: diagnostic.reason,
    warning: `Tell the user: memory search is paused because ${cause}.${priorFailure}`,
    action: newerIndex
      ? `Tell the user to upgrade OpenClaw or reindex explicitly: ${guidance}`
      : `Tell the user to run: ${guidance}`,
    staleness: {
      stale: true as const,
      warning: `Memory index is stale: ${diagnostic.reason} (owner: ${diagnostic.owner}, code: ${diagnostic.code}). Search results may be incomplete.${priorFailure}${pendingRebuild}`,
      action: newerIndex
        ? `Upgrade OpenClaw or reindex explicitly: ${guidance}`
        : `Run: ${guidance}`,
    },
  };
}

export function resolveMemorySearchStaleness(
  status: Pick<MemoryProviderStatus, "custom" | "lastSyncError"> &
    Partial<Pick<MemoryProviderStatus, "provider" | "requestedProvider" | "dirty">>,
  agentId?: string,
): { stale: true; warning: string; action: string } | null {
  const diagnostic = resolveMemoryIndexIdentityDiagnostic(status);
  if (diagnostic) {
    if (status.custom?.indexRebuildActive === true) {
      const lastFailure = status.lastSyncError?.trim();
      return {
        stale: true,
        warning: `Memory index rebuild is in progress. Results use the last published index and may be incomplete. ${lastFailure ? `The previous attempt failed: ${lastFailure}. ` : ""}${EMBEDDING_REBUILD_COST_DISCLOSURE}`,
        action: "Retry the search after the rebuild finishes.",
      };
    }
    return resolveMemoryIndexSearchDiagnostic(diagnostic, status, agentId).staleness;
  }
  const reason = status.lastSyncError?.trim();
  const warnings: string[] = [];
  const actions: string[] = [];
  for (const [field, kind] of [
    ["unreadableMemoryFolders", "folder"],
    ["unreadableMemoryFiles", "file"],
  ] as const) {
    const entries = status.custom?.[field];
    const unreadable = Array.isArray(entries)
      ? entries.flatMap((entry) => {
          const source = asNullableRecord(entry);
          return typeof source?.path === "string"
            ? [
                `"${source.path || "."}"${typeof source.code === "string" ? ` (${source.code})` : ""}`,
              ]
            : [];
        })
      : [];
    if (unreadable.length) {
      const plural = unreadable.length > 1;
      warnings.push(
        `Memory index is incomplete: memory ${kind}${plural ? "s" : ""} ${unreadable.join(", ")} cannot be read, so results from ${plural ? "them" : "it"} may be out of date or missing.`,
      );
      actions.push(
        `Make the ${kind}${plural ? "s" : ""} readable or remove ${plural ? "them" : "it"} from the memory paths.`,
      );
    }
  }
  if (!reason && warnings.length) {
    return { stale: true, warning: warnings.join(" "), action: actions.join(" ") };
  }
  if (!reason) {
    return status.dirty
      ? {
          stale: true,
          warning: "Memory index has pending updates. Results use the last published index.",
          action: `Retry after background indexing, or run: ${formatMemoryIndexRebuildGuidance(status, agentId)}`,
        }
      : null;
  }
  return {
    stale: true,
    warning: `Memory index is stale: ${reason}. Search results may be incomplete.`,
    action: `Run: ${formatMemoryIndexRebuildGuidance(status, agentId)}`,
  };
}

export async function readMemorySearchManagerStatus<Status>(
  manager: {
    status(): Status;
    statusAsync?(options?: { includeCounts?: boolean }): Promise<Status>;
  },
  options?: { includeCounts?: boolean },
): Promise<Status> {
  return manager.statusAsync ? manager.statusAsync(options) : manager.status();
}
