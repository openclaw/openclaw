import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { raceWithTimeout } from "@openclaw/retry";
import type { ThinkingCatalogEntry, ThinkLevel } from "../../auto-reply/thinking.shared.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveProviderModelProfilePolicy } from "../../plugins/provider-model-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { findModelInCatalog, prepareModelRunCapabilities } from "../model-catalog-lookup.js";
import { prepareProvisionalModelProfile } from "../model-profile-selection.js";
import type { PreparedCandidateModelProfile } from "../model-profile.types.js";
import { resolveCliRuntimeExecutionProvider } from "../model-runtime-aliases.js";
import { isCliProvider } from "../model-selection.js";
import {
  prepareModelThinkingPolicy,
  resolveConfiguredThinkingDefault,
} from "../model-thinking-default.js";
import { resolveCandidateAgentRuntime } from "../thinking-runtime.js";

export type RunEntryCandidateRoute = { kind: "cli"; backend: string } | { kind: "embedded" };

export function resolveRunEntryCliRuntime(params: {
  config: OpenClawConfig;
  provider: string;
  model: string;
  agentId: string;
  authProfileId?: string;
  preparedAuthStore?: AuthProfileStore;
  sessionRuntimeOverride?: string;
  pinnedHarnessId?: string;
}) {
  const runtime = params.sessionRuntimeOverride;
  if (runtime) {
    const useCliExecution =
      runtime !== params.pinnedHarnessId && isCliProvider(runtime, params.config);
    return {
      cliExecutionProvider: useCliExecution ? runtime : params.provider,
      useCliExecution,
    };
  }
  const cliExecutionProvider =
    resolveCliRuntimeExecutionProvider({
      provider: params.provider,
      cfg: params.config,
      agentId: params.agentId,
      modelId: params.model,
      authProfileId: params.authProfileId,
      preparedAuthStore: params.preparedAuthStore,
    }) ?? params.provider;
  return {
    cliExecutionProvider,
    useCliExecution: isCliProvider(cliExecutionProvider, params.config),
  };
}

export function isExplicitCliSelection(
  params: Parameters<typeof resolveRunEntryCliRuntime>[0] & {
    modelOverrideSource?: SessionEntry["modelOverrideSource"];
    runtimeOverrideSource?: SessionEntry["agentRuntimeOverrideSource"];
  },
) {
  return (
    (params.modelOverrideSource === "user" || params.runtimeOverrideSource === "user") &&
    resolveRunEntryCliRuntime(params).useCliExecution
  );
}

export function resolveRunEntryCandidateRoute(
  params: Parameters<typeof resolveRunEntryCliRuntime>[0],
): RunEntryCandidateRoute {
  const { useCliExecution, cliExecutionProvider } = resolveRunEntryCliRuntime(params);
  return useCliExecution ? { kind: "cli", backend: cliExecutionProvider } : { kind: "embedded" };
}

export type RunEntryThinkingInput = {
  pinnedLevel?: ThinkLevel;
  catalog?: ThinkingCatalogEntry[];
  configuredCatalog?: ThinkingCatalogEntry[];
  preparedModelProfile?: PreparedCandidateModelProfile;
  selected?: {
    provider: string;
    model: string;
    level?: ThinkLevel;
    explicit: boolean;
    turnExplicit?: boolean;
  };
  runtimeSessionEntry?: Pick<
    SessionEntry,
    "agentHarnessId" | "agentRuntimeOverride" | "modelSelectionLocked" | "pluginOwnerId"
  >;
  loadCatalog?: (
    provider: string,
    model: string,
    agentRuntime: string,
  ) => Promise<ThinkingCatalogEntry[]>;
};

export type RunEntryCandidatePlan = {
  runtime: string;
  thinkingCatalog?: ThinkingCatalogEntry[];
  thinkLevel: ThinkLevel;
  requestedThinkLevel: ThinkLevel;
  thinkingExplicit: boolean;
  thinkingTurnExplicit: boolean;
  preparedModelProfile?: PreparedCandidateModelProfile;
} & ReturnType<typeof prepareModelRunCapabilities>;

const CANDIDATE_CATALOG_WAIT_MS = 5_000;
const log = createSubsystemLogger("agents/run-entry");

export function createRunEntryCandidatePlanner(params: {
  cfg: OpenClawConfig;
  requested: { provider: string; model: string };
  agentId: string;
  sessionKey?: string;
  sessionEntry?: Pick<
    SessionEntry,
    "agentHarnessId" | "agentRuntimeOverride" | "modelSelectionLocked" | "pluginOwnerId"
  >;
  thinking?: RunEntryThinkingInput;
}) {
  const thinking = params.thinking;
  let previousProfile = thinking?.preparedModelProfile;
  const loads = new Map<string, Promise<ThinkingCatalogEntry[]>>();
  return async (
    provider: string,
    model: string,
    agentHarnessRuntimeOverride: string | undefined,
  ): Promise<RunEntryCandidatePlan> => {
    const runtime = resolveCandidateAgentRuntime({
      cfg: params.cfg,
      provider,
      modelId: model,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      sessionEntry: thinking?.runtimeSessionEntry ?? params.sessionEntry,
      agentRuntime: agentHarnessRuntimeOverride,
    });
    const selected =
      thinking?.selected &&
      normalizeProviderId(provider) === normalizeProviderId(thinking.selected.provider) &&
      model === thinking.selected.model
        ? thinking.selected
        : undefined;
    const target = { cfg: params.cfg, agentId: params.agentId, provider, model };
    const requested =
      (selected ? selected.level : thinking?.pinnedLevel) ??
      resolveConfiguredThinkingDefault(target);
    const configuredLevel = selected ? selected.level : requested;
    let catalog = thinking?.catalog;
    let row = catalog && findModelInCatalog(catalog, provider, model);
    if (thinking?.loadCatalog && (configuredLevel !== "off" || runtime !== "openclaw" || !row)) {
      const key = `${provider}/${model}\0${runtime}`;
      let load = loads.get(key);
      if (!load) {
        load = thinking.loadCatalog(provider, model, runtime);
        load.catch(() => undefined);
        loads.set(key, load);
      }
      const refreshed = await raceWithTimeout(
        load,
        CANDIDATE_CATALOG_WAIT_MS,
        () => {
          log.warn(
            `thinking catalog for ${provider}/${model} (${runtime}) is still loading after ${CANDIDATE_CATALOG_WAIT_MS} ms; planning with the admitted catalog`,
          );
          return undefined;
        },
        { ref: false },
      );
      const refreshedRow = refreshed && findModelInCatalog(refreshed, provider, model);
      if (refreshedRow) {
        catalog = refreshed;
        row = refreshedRow;
      }
    }
    const preparedModelProfile = prepareProvisionalModelProfile({
      config: params.cfg,
      agentId: params.agentId,
      sessionEntry: thinking?.runtimeSessionEntry ?? params.sessionEntry,
      provider,
      modelId: model,
      wireModelId: row?.id,
      selectedModel: row,
      modelParams: row?.params,
      runtime,
      policy: resolveProviderModelProfilePolicy({ provider }),
      previous: previousProfile,
    });
    previousProfile = preparedModelProfile;
    const selection = prepareModelThinkingPolicy({
      ...target,
      catalog,
      // The admitted row can differ from the user's spelling. Resolving it
      // again by literal ID would discard the profile's wire identity.
      catalogResolver: row ? () => row : undefined,
      agentRuntime: runtime,
      preparedModelProfile,
    }).select(requested);
    return {
      runtime,
      thinkingCatalog: catalog,
      thinkLevel:
        !row &&
        runtime === "openclaw" &&
        configuredLevel !== undefined &&
        (provider !== params.requested.provider || model !== params.requested.model)
          ? configuredLevel
          : selection.level,
      requestedThinkLevel: selection.requestedLevel,
      thinkingExplicit: selected ? selected.explicit : configuredLevel !== undefined,
      thinkingTurnExplicit: selected ? selected.turnExplicit === true : false,
      preparedModelProfile,
      ...prepareModelRunCapabilities({
        entry: row,
        configuredEntry:
          thinking?.configuredCatalog &&
          findModelInCatalog(thinking.configuredCatalog, provider, model),
        agentRuntime: runtime,
      }),
    };
  };
}
