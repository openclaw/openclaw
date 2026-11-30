import path from "node:path";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { WINDOWS_AI_LOCAL_AUTH_MARKER, WINDOWS_AI_PROVIDER_ID } from "./defaults.js";
import type { WindowsAiHelper } from "./helper.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const loadHelper = createLazyRuntimeModule(() => import("./helper.js"));
const loadSetup = createLazyRuntimeModule(() => import("./setup.js"));
const loadStream = createLazyRuntimeModule(() => import("./stream.js"));

const ACQUISITION_FLAG = "--allow-execution-provider-acquisition";

type PluginState = {
  helper: () => Promise<WindowsAiHelper>;
  stream: StreamFn;
  stop: () => Promise<void>;
};
const states = new WeakMap<OpenClawPluginApi, PluginState>();

/** Launch argv from operator config; acquisition is opt-in and never defaulted. */
export function resolveWindowsAiLaunch(pluginConfig: unknown): {
  argv: string[];
  generationAllowed: boolean;
} {
  const config = isRecord(pluginConfig) ? pluginConfig : {};
  const helperPath = typeof config.helperPath === "string" ? config.helperPath.trim() : "";
  if (!helperPath || !path.win32.isAbsolute(helperPath)) {
    throw new Error(
      "Windows AI needs a helper you build: set plugins.entries.windows-ai.config.helperPath to the absolute path of OpenClaw.WindowsAi.Helper.exe, then retry.",
    );
  }
  const generationAllowed = config.allowExecutionProviderAcquisition === true;
  return {
    argv: generationAllowed ? [helperPath, ACQUISITION_FLAG] : [helperPath],
    generationAllowed,
  };
}

/** One warm helper per plugin registration, created on first use. */
function stateFor(api: OpenClawPluginApi): PluginState {
  let state = states.get(api);
  if (!state) {
    let created: WindowsAiHelper | undefined;
    const helper = async () => {
      const { createWindowsAiHelper } = await loadHelper();
      return (created ??= createWindowsAiHelper(resolveWindowsAiLaunch(api.pluginConfig)));
    };
    state = {
      helper,
      stream: async (...args) =>
        (await loadStream()).createWindowsAiStream(await helper())(...args),
      stop: async () => {
        await created?.stop();
      },
    };
    states.set(api, state);
  }
  return state;
}

export default defineSingleProviderPluginEntry({
  id: WINDOWS_AI_PROVIDER_ID,
  name: "Windows AI",
  description: "Experimental on-device Windows AI utility model through an operator-built helper",
  manifest,
  provider: (api) => {
    const { helper, stream } = stateFor(api);
    return {
      label: "Windows AI",
      docsPath: "/plugins/windows-ai",
      extraAuth: [
        {
          id: "local",
          label: "Windows AI (experimental, on-device)",
          kind: "custom",
          wizard: { modelTarget: "utility" },
          run: async (ctx) => (await loadSetup()).runWindowsAiSetup(ctx, helper),
          runNonInteractive: async (ctx) =>
            (await loadSetup()).configureWindowsAiNonInteractive(ctx, helper),
          validateNonInteractive: async (ctx) =>
            (await loadSetup()).validateWindowsAiNonInteractive(ctx, helper),
        },
      ],
      catalog: {
        order: "late",
        run: async (ctx) => {
          const provider = ctx.config.models?.providers?.[WINDOWS_AI_PROVIDER_ID];
          return provider && process.platform === "win32" ? { provider } : null;
        },
      },
      resolveSyntheticAuth: ({ providerConfig }) =>
        process.platform === "win32" && providerConfig
          ? {
              apiKey: WINDOWS_AI_LOCAL_AUTH_MARKER,
              source: "on-device Windows AI helper",
              mode: "api-key",
            }
          : undefined,
      buildMissingAuthMessage: () =>
        "Set plugins.entries.windows-ai.config.helperPath on Windows, then run openclaw onboard and choose Windows AI. No API key is required.",
      createStreamFn: () => stream,
      wrapSimpleCompletionStreamFn: () => stream,
    };
  },
  register(api) {
    const { stop } = stateFor(api);
    api.registerService({ id: "windows-ai-helper", start: () => {}, stop });
    api.lifecycle.onDispose?.(stop);
  },
});
