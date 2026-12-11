import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCliRuntimeExecutionProvider } from "../model-runtime-aliases.js";
import { isCliProvider } from "../model-selection.js";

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
