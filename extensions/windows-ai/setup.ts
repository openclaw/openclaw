import type {
  OpenClawConfig,
  ProviderAuthContext,
  ProviderAuthMethodNonInteractiveContext,
  ProviderAuthResult,
} from "openclaw/plugin-sdk/plugin-entry";
import { ensureModelAllowlistEntry } from "openclaw/plugin-sdk/provider-onboard";
import {
  buildWindowsAiProviderConfig,
  WINDOWS_AI_MODEL_REF,
  WINDOWS_AI_PROVIDER_ID,
} from "./defaults.js";
import type { WindowsAiHelper, WindowsAiStatus } from "./helper.js";

const SETUP_NOTES = [
  "Windows AI is an experimental on-device utility model. Choose a separate primary model for regular agent conversations.",
  "Windows AI answers one text message at a time without tools. It cannot enforce an output token limit.",
  "Status reports package presence only; NPU readiness is unknown until the first model load.",
  "The first model load may download an NPU execution provider through Windows. Aion Instruct is a preview under Microsoft's preview license.",
];

function presence(name: string, facts: WindowsAiStatus["framework"]["windowsAppRuntime"]) {
  return facts.state === "present"
    ? undefined
    : `${name} is ${facts.state}${facts.hresult ? ` (${facts.hresult})` : ""}`;
}

/** Status proves package presence and operator consent only, never a model load. */
function requireUsableStatus(status: WindowsAiStatus): void {
  if (!status.architecture.supported) {
    throw new Error(
      `Windows AI does not support ${status.architecture.process} processes. Build the helper for this device architecture.`,
    );
  }
  const missing = [
    presence("Windows App Runtime", status.framework.windowsAppRuntime),
    presence("the Aion Instruct framework", status.framework.aionInstructPreview),
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new Error(
      `Windows AI is not ready: ${missing.join("; ")}. Install the preview framework per the helper README, then retry.`,
    );
  }
  if (!status.generation.enabled) {
    throw new Error(
      "Windows AI generation is disabled. Set plugins.entries.windows-ai.config.allowExecutionProviderAcquisition to true to allow the first model load to download an NPU execution provider, then retry.",
    );
  }
}

async function checkedStatus(helper: () => Promise<WindowsAiHelper>, signal?: AbortSignal) {
  requireUsableStatus(await (await helper()).status({ signal }));
}

export async function runWindowsAiSetup(
  ctx: ProviderAuthContext,
  helper: () => Promise<WindowsAiHelper>,
): Promise<ProviderAuthResult> {
  await checkedStatus(helper, ctx.signal);
  return {
    profiles: [],
    defaultModel: WINDOWS_AI_MODEL_REF,
    notes: SETUP_NOTES,
    configPatch: {
      models: { providers: { [WINDOWS_AI_PROVIDER_ID]: buildWindowsAiProviderConfig() } },
      agents: {
        defaults: {
          models: { [WINDOWS_AI_MODEL_REF]: { agentRuntime: { id: "openclaw" } } },
        },
      },
    },
  };
}

export async function validateWindowsAiNonInteractive(
  ctx: Pick<ProviderAuthMethodNonInteractiveContext, "runtime">,
  helper: () => Promise<WindowsAiHelper>,
): Promise<boolean> {
  try {
    await checkedStatus(helper);
    return true;
  } catch (error) {
    ctx.runtime.error(error instanceof Error ? error.message : String(error));
    return false;
  }
}

export async function configureWindowsAiNonInteractive(
  ctx: ProviderAuthMethodNonInteractiveContext,
  helper: () => Promise<WindowsAiHelper>,
): Promise<OpenClawConfig> {
  await checkedStatus(helper);
  return ensureModelAllowlistEntry({
    cfg: {
      ...ctx.config,
      models: {
        ...ctx.config.models,
        providers: {
          ...ctx.config.models?.providers,
          [WINDOWS_AI_PROVIDER_ID]: buildWindowsAiProviderConfig(),
        },
      },
      agents: {
        ...ctx.config.agents,
        defaults: {
          ...ctx.config.agents?.defaults,
          utilityModel: WINDOWS_AI_MODEL_REF,
          models: {
            ...ctx.config.agents?.defaults?.models,
            [WINDOWS_AI_MODEL_REF]: {
              ...ctx.config.agents?.defaults?.models?.[WINDOWS_AI_MODEL_REF],
              agentRuntime: { id: "openclaw" },
            },
          },
        },
      },
    },
    modelRef: WINDOWS_AI_MODEL_REF,
  });
}
