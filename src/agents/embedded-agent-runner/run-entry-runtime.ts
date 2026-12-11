import { raceWithTimeout } from "@openclaw/retry";
import type { ThinkLevel } from "../../auto-reply/thinking.shared.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveProviderModelProfilePolicy } from "../../plugins/provider-model-profiles.js";
import { findModelInCatalog, prepareModelRunCapabilities } from "../model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../model-catalog.types.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import type { PreparedCandidateModelProfile } from "../model-profile.types.js";
import { resolveCliRuntimeExecutionProvider } from "../model-runtime-aliases.js";
import { isCliProvider } from "../model-selection.js";
import {
  resolveConfiguredThinkingDefault,
  resolveThinkingSelection,
} from "../model-thinking-default.js";
import { resolveCandidateAgentRuntime } from "../thinking-runtime.js";

export type RunEntryCandidateRoute = { kind: "cli"; backend: string } | { kind: "embedded" };

/** Select a candidate's CLI route without reinterpreting a locked harness as a backend. */
export function resolveRunEntryCliRuntime(params: {
  config: OpenClawConfig;
  provider: string;
  model: string;
  agentId: string;
  authProfileId?: string;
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
    }) ?? params.provider;
  return {
    cliExecutionProvider,
    useCliExecution: isCliProvider(cliExecutionProvider, params.config),
  };
}

export function resolveRunEntryCandidateRoute(
  params: Parameters<typeof resolveRunEntryCliRuntime>[0],
): RunEntryCandidateRoute {
  const { useCliExecution, cliExecutionProvider } = resolveRunEntryCliRuntime(params);
  return useCliExecution ? { kind: "cli", backend: cliExecutionProvider } : { kind: "embedded" };
}

export type RunEntryThinkingInput = {
  pinnedLevel?: ThinkLevel;
  catalog?: ModelCatalogEntry[];
  configuredCatalog?: ModelCatalogEntry[];
  preparedModelProfile?: PreparedCandidateModelProfile;
  loadCatalog?: (
    provider: string,
    model: string,
    agentRuntime: string,
  ) => Promise<ModelCatalogEntry[]>;
};

export type RunEntryCandidatePlan = {
  runtime: string;
  thinkingCatalog?: ModelCatalogEntry[];
  thinkLevel: ThinkLevel;
  requestedThinkLevel: ThinkLevel;
  thinkingExplicit: boolean;
  preparedModelProfile: PreparedCandidateModelProfile;
} & ReturnType<typeof prepareModelRunCapabilities>;

const CANDIDATE_CATALOG_WAIT_MS = 5_000;
const log = createSubsystemLogger("agents/run-entry");

export function createRunEntryCandidatePlanner(params: {
  cfg: OpenClawConfig;
  requested: { provider: string; model: string };
  agentId: string;
  sessionKey?: string;
  sessionEntry?: Pick<SessionEntry, "agentHarnessId" | "agentRuntimeOverride">;
  thinking?: RunEntryThinkingInput;
}) {
  const thinking = params.thinking;
  let previousProfile = thinking?.preparedModelProfile;
  const loads = new Map<string, Promise<ModelCatalogEntry[]>>();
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
      sessionEntry: params.sessionEntry,
      agentRuntime: agentHarnessRuntimeOverride,
    });
    const configuredLevel =
      thinking?.pinnedLevel ??
      resolveConfiguredThinkingDefault({
        cfg: params.cfg,
        agentId: params.agentId,
        provider,
        model,
      });
    let catalog = thinking?.catalog;
    if (
      thinking?.loadCatalog &&
      (configuredLevel !== "off" ||
        runtime !== "openclaw" ||
        !findModelInCatalog(catalog ?? [], provider, model))
    ) {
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
      if (refreshed && findModelInCatalog(refreshed, provider, model)) {
        catalog = refreshed;
      }
    }
    const row = findModelInCatalog(catalog ?? [], provider, model);
    const preparedModelProfile = prepareCandidateModelProfile({
      provider,
      modelId: model,
      wireModelId: row?.id,
      modelParams: row?.params,
      runtime,
      policy: resolveProviderModelProfilePolicy({ provider }),
      previous: previousProfile,
    });
    previousProfile = preparedModelProfile;
    const selection = resolveThinkingSelection({
      cfg: params.cfg,
      agentId: params.agentId,
      provider,
      model,
      level: configuredLevel,
      catalog,
      agentRuntime: runtime,
      preparedModelProfile,
    });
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
      thinkingExplicit: configuredLevel !== undefined,
      preparedModelProfile,
      ...prepareModelRunCapabilities(
        [catalog, thinking?.configuredCatalog ?? []],
        [provider, model, runtime],
      ),
    };
  };
}
