import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../../../agents/prepared-model-runtime-generation-scope.js";
import { runWithAgentWorkspaceReadiness } from "../../../agents/workspace-readiness.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../../plugins/runtime/generation-scope.js";

export function runOutsideAdmittedTurnScopes<T>(run: () => Promise<T>): Promise<T> {
  return runOutsidePreparedModelRuntimePluginGenerationScope(() =>
    runOutsidePluginRuntimeGenerationScope(() => runWithAgentWorkspaceReadiness(undefined, run)),
  );
}
