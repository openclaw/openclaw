import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  resolveSupportedThinkingLevel,
  type ThinkLevel,
  type ThinkingCatalogEntry,
} from "../auto-reply/thinking.js";
/** Resolves the concrete harness runtime that owns the next agent turn. */
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAvailableAgentHarnessPolicy } from "./harness/availability.js";
import { resolveAutoAgentHarnessId } from "./harness/support.js";
import type { AgentRuntimePolicyScope } from "./model-runtime-policy.js";
import { resolveSessionRuntimeOverrideForProvider } from "./session-runtime-compat.js";

export function hasResolvedThinkingCatalogEntry(params: {
  catalog?: readonly ThinkingCatalogEntry[];
  provider: string;
  model: string;
  agentRuntime?: string;
}): boolean {
  const modelId = normalizeOptionalString(params.model);
  if (!modelId) {
    return false;
  }
  const normalizedProvider = normalizeProviderId(params.provider);
  const entry = params.catalog?.find(
    (candidate) =>
      normalizeProviderId(candidate.provider) === normalizedProvider && candidate.id === modelId,
  );
  return (
    entry?.reasoning !== undefined &&
    (params.agentRuntime === undefined ||
      entry.nativeRuntime === undefined ||
      entry.nativeRuntime === params.agentRuntime)
  );
}

export function normalizeThinkingCatalogProviders<T extends ThinkingCatalogEntry>(
  catalog: readonly T[],
): T[] {
  return catalog.map((entry) => {
    const provider = normalizeProviderId(entry.provider);
    return provider === entry.provider ? entry : Object.assign({}, entry, { provider });
  });
}

/** Convert residual auto policy into the built-in fallback when no registry selection is needed. */
export function concretizeAgentRuntime(runtime: string): string {
  return runtime === "auto" ? "openclaw" : runtime;
}

/** Resolves session and configured runtime policy, retaining placement for implicit selection. */
export function resolveEffectiveAgentRuntime(
  params: {
    cfg: OpenClawConfig;
    provider: string;
    modelId: string;
    modelApi?: string | null;
    modelBaseUrl?: unknown;
    /** Existing placement owns runtime selection only when policy is implicit. */
    placementRuntime?: string;
    /** Auto selection already resolved for the same provider and model without route hints. */
    preparedAutoRuntime?: string;
    sessionEntry?: Pick<
      SessionEntry,
      "agentHarnessId" | "agentRuntimeOverride" | "modelSelectionLocked"
    >;
    /** Execution applies the implicit-runtime fallback that a turn would take. */
    mode?: "execution" | "projection";
  } & AgentRuntimePolicyScope,
): string {
  const sessionRuntime = resolveSessionRuntimeOverrideForProvider({
    provider: params.provider,
    entry: params.sessionEntry,
    cfg: params.cfg,
  });
  const policy = resolveAvailableAgentHarnessPolicy({
    ...params,
    mode: params.mode ?? "projection",
    config: params.cfg,
    modelProvider: {
      api: params.modelApi ?? undefined,
      baseUrl: normalizeOptionalString(params.modelBaseUrl),
    },
    agentHarnessId: params.sessionEntry?.modelSelectionLocked ? sessionRuntime : undefined,
    agentHarnessRuntimeOverride: sessionRuntime,
  });
  const runtime =
    policy.runtimeSource === "implicit"
      ? (params.placementRuntime ?? policy.runtime)
      : policy.runtime;
  if (runtime === "auto") {
    // Reuse the loaded harness registry without triggering plugin discovery.
    // This keeps thinking policy aligned with the harness that would own the turn.
    return (
      params.preparedAutoRuntime ??
      resolveAutoAgentHarnessId({
        provider: params.provider,
        modelId: params.modelId,
        config: params.cfg,
        mode: params.mode,
        ...(params.agentScope
          ? { agentScope: params.agentScope, sessionKey: params.sessionKey }
          : {}),
      }) ??
      "openclaw"
    );
  }
  return concretizeAgentRuntime(runtime);
}

/** Resolves the concrete runtime that owns a candidate turn; a concrete caller selection wins. */
export function resolveCandidateAgentRuntime(params: {
  cfg?: OpenClawConfig;
  provider: string;
  modelId: string;
  agentId?: string;
  sessionKey?: string;
  sessionEntry?: Pick<SessionEntry, "agentHarnessId" | "agentRuntimeOverride">;
  /** Concrete harness already selected by the caller, when selection is pinned. */
  agentRuntime?: string | null;
}): string {
  const concreteRuntime = params.agentRuntime?.trim().toLowerCase();
  if (concreteRuntime && concreteRuntime !== "auto" && concreteRuntime !== "default") {
    return concreteRuntime;
  }
  return resolveEffectiveAgentRuntime({
    cfg: params.cfg ?? {},
    provider: params.provider,
    modelId: params.modelId,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionEntry: params.sessionEntry,
  });
}

/** Revalidates a turn-local thinking level after fallback selects its actual model/runtime. */
export function resolveCandidateThinkingLevel(
  params: Parameters<typeof resolveCandidateAgentRuntime>[0] & {
    level?: ThinkLevel;
    catalog?: ThinkingCatalogEntry[];
    /**
     * Logical model's reasoning policy. A runtime row carries only its own
     * capabilities, so callers that grade against a selected row must supply
     * the logical policy the session validator also applies.
     */
    configuredReasoning?: boolean;
  },
): ThinkLevel | undefined {
  if (!params.level) {
    return undefined;
  }
  return resolveSupportedThinkingLevel({
    provider: params.provider,
    model: params.modelId,
    level: params.level,
    catalog: params.catalog,
    configuredReasoning: params.configuredReasoning,
    agentRuntime: resolveCandidateAgentRuntime(params),
  });
}
