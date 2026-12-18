import assert from "node:assert/strict";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import type { RunEmbeddedAgentParams } from "../embedded-agent-runner/run/params.js";
import type { AgentHarnessImplementation } from "../harness/types.js";
import { prepareAgentRuntimeAuth } from "./prepare-auth.js";

const preparedMetadata = createPluginMetadataSnapshotFixture();

export function prepareAuthFixture(params: Parameters<typeof prepareAgentRuntimeAuth>[0]) {
  return prepareAgentRuntimeAuth({ metadataSnapshot: preparedMetadata, ...params });
}

export async function prepareResolvedAuthPlanFixture(
  attempt: RunEmbeddedAgentParams,
  scope: { agentDir: string; workspaceDir: string },
) {
  const [{ createEmptyAgentDiscoveryStores, resolveModelAsync }, { prepareEmbeddedRunAuthPlan }] =
    await Promise.all([
      import("../embedded-agent-runner/model.js"),
      import("../embedded-agent-runner/run/auth-plan.js"),
    ]);
  assert(attempt.provider);
  assert(attempt.model);
  const resolved = await resolveModelAsync(
    attempt.provider,
    attempt.model,
    scope.agentDir,
    attempt.config,
    {
      ...createEmptyAgentDiscoveryStores(),
      modelIdSource: "selected",
      workspaceDir: scope.workspaceDir,
    },
  );
  const initialModel = resolved.model;
  assert(initialModel, resolved.error);
  let runtimeModel = initialModel;
  let harness: AgentHarnessImplementation = {
    id: "openclaw",
    label: "Auth preparation fixture",
    supports: () => ({ supported: true }),
    runAttempt: async () => {
      throw new Error("No provider execution in auth preparation proof");
    },
  };
  return await prepareEmbeddedRunAuthPlan({
    assertCurrent: () => attempt.abortSignal?.throwIfAborted(),
    runParams: attempt,
    provider: attempt.provider,
    modelId: attempt.model,
    model: initialModel,
    ...scope,
    nativeModelOwned: false,
    authStorage: resolved.authStorage,
    modelRegistry: resolved.modelRegistry,
    getAgentHarness: () => harness,
    setAgentHarness: (next) => {
      harness = next;
    },
    getRuntimeModel: () => runtimeModel,
    getEffectiveModel: () => runtimeModel,
    applyResolvedRuntimeModel: (next) => {
      runtimeModel = next;
    },
    selectHarnessForPreparedAttempts: () => harness,
  });
}
