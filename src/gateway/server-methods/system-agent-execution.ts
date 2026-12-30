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
} from "../../system-agent/setup-inference.js";
import { sleep } from "../../utils/sleep.js";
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

const SAVED_SETTINGS_WAIT_TIMEOUT_MS = 30_000;
type SettingsContext = Pick<GatewayRequestContext, "getRuntimeConfig" | "isConfigReloadSettled">;

async function createSavedSettingsCheck(context: SettingsContext) {
  const { readConfigFileSnapshot } = await import("../../config/config.js");
  const runtimeConfig = context.getRuntimeConfig();
  const appliedHash = getRuntimeConfigAppliedHash();
  const isCurrent = () =>
    appliedHash !== null &&
    context.isConfigReloadSettled() &&
    context.getRuntimeConfig() === runtimeConfig &&
    getRuntimeConfigAppliedHash() === appliedHash;
  return async () => {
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
}

export async function waitForSavedSettings(context: SettingsContext, signal: AbortSignal) {
  const deadline = performance.now() + SAVED_SETTINGS_WAIT_TIMEOUT_MS;
  while (
    getRuntimeConfigAppliedHash() !== null &&
    !signal.aborted &&
    performance.now() < deadline &&
    !(await (
      await createSavedSettingsCheck(context)
    )())
  ) {
    await sleep(250);
  }
}

export async function verifyGatewaySetupInference(params: {
  agentId?: string;
  modelTarget?: "primary" | "utility";
  runtime: RuntimeEnv;
  context: SettingsContext;
}): Promise<VerifySetupInferenceResult> {
  const { verifySetupInference } = await import("../../system-agent/setup-inference.js");
  const isApplied = await createSavedSettingsCheck(params.context);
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
      const { activateSetupInference } = await import("../../system-agent/setup-inference.js");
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
