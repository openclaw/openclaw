import { createTrajectoryRuntimeRecorder } from "../../../trajectory/runtime.js";
import { isBuiltInOpenClawAgentHarness } from "../../harness/builtin-openclaw.js";
import type { AgentHarnessImplementation } from "../../harness/types.js";
import { resolveAttemptTrajectoryAttribution } from "./runtime-resolution.js";
import { projectTrajectorySessionTarget } from "./shared-run-context.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export async function prepareEmbeddedHarnessTrajectory(input: {
  attempt: Pick<
    EmbeddedRunAttemptParams,
    "config" | "runId" | "disableTrajectory" | "sessionPersistence"
  >;
  harness: AgentHarnessImplementation;
  model: { api?: string; provider?: string };
  modelId: string;
  provider: string;
  runtimePlan: Parameters<typeof resolveAttemptTrajectoryAttribution>[0]["runtimePlan"];
  sessionId: string;
  sessionKey?: string;
  sessionFile: string;
  sessionTarget?: EmbeddedRunAttemptParams["sessionTarget"];
  workspaceDir: string;
}) {
  const { attempt } = input;
  if (
    isBuiltInOpenClawAgentHarness(input.harness) ||
    attempt.disableTrajectory ||
    attempt.sessionPersistence === "detached"
  ) {
    return undefined;
  }
  const attribution = resolveAttemptTrajectoryAttribution(input);
  return await createTrajectoryRuntimeRecorder({
    cfg: attempt.config,
    env: process.env,
    runId: attempt.runId,
    sessionId: input.sessionId,
    sessionKey: input.sessionKey,
    sessionFile: input.sessionFile,
    ...projectTrajectorySessionTarget(input.sessionTarget, true),
    provider: attribution.provider,
    modelId: attribution.modelId,
    modelApi: attribution.modelApi,
    workspaceDir: input.workspaceDir,
  });
}
