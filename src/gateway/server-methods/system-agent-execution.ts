import { createAsyncLock } from "@openclaw/fs-safe/advanced";
import {
  getRuntimeConfigAppliedHash,
  hashRuntimeConfigValue,
} from "../../config/runtime-snapshot.js";
import { enqueueCommandInLane, setCommandLaneConcurrency } from "../../process/command-queue.js";
import { CommandLane } from "../../process/lanes.js";
import { defaultRuntime, type RuntimeEnv } from "../../runtime.js";
import type {
  ActivateSetupInferenceParams,
  ActivateSetupInferenceResult,
  VerifySetupInferenceResult,
} from "../../setup-inference/setup-inference.js";
import type { WizardProgress } from "../../wizard/prompts.js";
import type { GatewayRequestContext } from "./types.js";

export function createSystemAgentGatewayRuntime(): RuntimeEnv {
  return {
    ...defaultRuntime,
    exit: (code: number | undefined): never => {
      throw new Error(`setup step exited with code ${String(code)}`);
    },
  };
}

const withSystemAgentExecution = createAsyncLock();

export async function runSystemAgentGatewayTask<T>(task: () => Promise<T>): Promise<T> {
  setCommandLaneConcurrency(CommandLane.SystemAgent, Number.MAX_SAFE_INTEGER);
  return await enqueueCommandInLane(CommandLane.SystemAgent, () => withSystemAgentExecution(task));
}

export async function verifyGatewaySetupInference(params: {
  agentId?: string;
  modelTarget?: "primary" | "utility";
  runtime: RuntimeEnv;
  context: Pick<GatewayRequestContext, "getRuntimeConfig" | "isConfigReloadSettled">;
}): Promise<VerifySetupInferenceResult> {
  const [{ readConfigFileSnapshot }, { verifySetupInference }] = await Promise.all([
    import("../../config/config.js"),
    import("../../setup-inference/setup-inference.js"),
  ]);
  const runtimeConfig = params.context.getRuntimeConfig();
  const appliedHash = getRuntimeConfigAppliedHash();
  const isCurrent = () =>
    appliedHash !== null &&
    params.context.isConfigReloadSettled() &&
    params.context.getRuntimeConfig() === runtimeConfig &&
    getRuntimeConfigAppliedHash() === appliedHash;
  const isApplied = async () => {
    if (!isCurrent()) {
      return false;
    }
    const snapshot = await readConfigFileSnapshot();
    return (
      snapshot.exists &&
      snapshot.valid &&
      hashRuntimeConfigValue(snapshot.sourceConfig) === appliedHash &&
      isCurrent()
    );
  };
  const unavailable: VerifySetupInferenceResult = {
    ok: false,
    status: "unavailable",
    error:
      "Gateway settings are saved but not active yet. Wait for application or restart to finish, then retry verification.",
  };
  if (!(await isApplied())) {
    return unavailable;
  }
  const verification = await verifySetupInference({
    runtime: params.runtime,
    ...(params.modelTarget ? { modelTarget: params.modelTarget } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
  });
  return (await isApplied()) ? verification : unavailable;
}

export async function activateGatewaySetupInference(
  params: Omit<ActivateSetupInferenceParams, "onActivationCompletion" | "onActivationStarted">,
): Promise<ActivateSetupInferenceResult> {
  let complete: (() => Promise<boolean>) | undefined;
  let restartRequired: boolean | undefined;
  let activationProgress: WizardProgress | undefined;
  let result: ActivateSetupInferenceResult;
  try {
    result = await runSystemAgentGatewayTask(async () => {
      const { activateSetupInference } = await import("../../setup-inference/setup-inference.js");
      return activateSetupInference({
        ...params,
        onActivationStarted: () => {
          const message = "Turning on your AI connection…";
          if (activationProgress) {
            activationProgress.update(message);
          } else {
            activationProgress = params.prompter?.progress(message);
          }
        },
        onActivationCompletion: (completion) => {
          complete = completion;
        },
      });
    });
  } finally {
    try {
      restartRequired = await complete?.();
    } finally {
      activationProgress?.stop();
    }
  }
  return result.ok && restartRequired ? { ...result, gatewayRestartRequired: true } : result;
}
