import { pathToFileURL } from "node:url";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  createPluginRuntimeProcessEntrypoint,
  resolveRuntimeWorkerUrl,
} from "openclaw/plugin-sdk/process-runtime";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { FOUNDRY_LOCAL_AUTH_MARKER, FOUNDRY_LOCAL_PROVIDER_ID } from "./src/defaults.js";
import type { FoundryLocalRuntime } from "./src/runtime.js";
import { createFoundryLocalTool, FOUNDRY_LOCAL_TOOL_NAME } from "./src/tool.js";

const loadRuntimeModule = createLazyRuntimeModule(() => import("./src/runtime.js"));
const loadSetup = createLazyRuntimeModule(() => import("./src/setup.js"));
const loadStream = createLazyRuntimeModule(() => import("./src/stream.js"));

type PluginState = {
  runtime: () => Promise<FoundryLocalRuntime>;
  stream: StreamFn;
  stop: () => Promise<void>;
};
const states = new WeakMap<OpenClawPluginApi, PluginState>();

function workerUrl(api: OpenClawPluginApi): URL {
  if (!api.runtimeSource) {
    throw new Error("Foundry Local requires runtime entrypoint metadata from its OpenClaw host.");
  }
  return resolveRuntimeWorkerUrl(
    createPluginRuntimeProcessEntrypoint(
      "foundryLocalInference",
      pathToFileURL(api.runtimeSource).href,
    ),
  );
}

/** One worker per plugin registration, shared by the provider stream and the bounded tool. */
function stateFor(api: OpenClawPluginApi): PluginState {
  let state = states.get(api);
  if (!state) {
    // Cache the initialization itself so concurrent first callers share one worker client.
    let created: Promise<FoundryLocalRuntime> | undefined;
    const runtime = () =>
      (created ??= loadRuntimeModule().then((module) =>
        module.createFoundryLocalRuntime(workerUrl(api)),
      ));
    state = {
      runtime,
      stream: async (...args) =>
        (await loadStream()).createFoundryLocalStream((await runtime()).client)(...args),
      stop: async () => {
        const current = await created?.catch(() => undefined);
        await current?.client.stop();
      },
    };
    states.set(api, state);
  }
  return state;
}

export default defineSingleProviderPluginEntry({
  id: FOUNDRY_LOCAL_PROVIDER_ID,
  name: "Foundry Local",
  description: "On-device Microsoft Foundry Local models for Utility work on Windows",
  manifest,
  provider: (api) => {
    const { runtime, stream } = stateFor(api);
    return {
      label: "Foundry Local",
      docsPath: "/plugins/foundry-local",
      extraAuth: [
        {
          id: "local",
          label: "Foundry Local (on-device)",
          kind: "custom",
          wizard: { modelTarget: "utility" },
          run: async (ctx) => (await loadSetup()).runFoundryLocalSetup(ctx, await runtime()),
        },
      ],
      catalog: {
        order: "late",
        run: async (ctx) => {
          const provider = ctx.config.models?.providers?.[FOUNDRY_LOCAL_PROVIDER_ID];
          return provider && process.platform === "win32" ? { provider } : null;
        },
      },
      resolveSyntheticAuth: ({ providerConfig }) =>
        process.platform === "win32" && providerConfig
          ? {
              apiKey: FOUNDRY_LOCAL_AUTH_MARKER,
              source: "on-device Foundry Local",
              mode: "api-key",
            }
          : undefined,
      buildMissingAuthMessage: () =>
        "Run openclaw onboard on Windows and choose Foundry Local to install its runtime and pick a downloaded model. No API key is required.",
      createStreamFn: () => stream,
      wrapSimpleCompletionStreamFn: () => stream,
    };
  },
  register(api) {
    const { stream, stop } = stateFor(api);
    api.registerTool((ctx) => createFoundryLocalTool({ ctx, fallbackConfig: api.config, stream }), {
      name: FOUNDRY_LOCAL_TOOL_NAME,
    });
    api.registerService({ id: "foundry-local-worker", start: () => {}, stop });
    api.lifecycle.onDispose?.(stop);
    api.registerCli(
      async (context) => {
        const [{ registerFoundryLocalCli }, { createFoundryLocalRuntime }] = await Promise.all([
          import("./src/cli.js"),
          loadRuntimeModule(),
        ]);
        registerFoundryLocalCli(context, () => createFoundryLocalRuntime(workerUrl(api)));
      },
      {
        descriptors: [
          {
            name: "foundry-local",
            description: "Install the Foundry Local runtime and manage on-device models",
            hasSubcommands: true,
          },
        ],
      },
    );
  },
});
