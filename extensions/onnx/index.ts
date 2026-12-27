import { pathToFileURL } from "node:url";
import { definePluginEntry, type OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import {
  createPluginRuntimeProcessEntrypoint,
  resolveRuntimeWorkerUrl,
} from "openclaw/plugin-sdk/process-runtime";
import { findModel } from "./src/catalog.js";
import { ConfigSchema, resolveOnnxConfig } from "./src/config.js";
import { createPreparedOnnxProvider } from "./src/decisions.js";
import type { startLocalEmbeddings } from "./src/embeddings.js";
import { InferenceWorkerClient } from "./src/worker-client.js";

function selectedModels(config: OpenClawConfig): string[] {
  const selectors = [
    config.agents?.defaults?.decisionModel,
    ...Object.values(config.agents?.entries ?? {}).map((agent) => agent.decisionModel),
  ];
  return [
    ...new Set(
      selectors.flatMap((selector) => {
        if (typeof selector !== "string" || !selector.startsWith("onnx/")) {
          return [];
        }
        const id = selector.slice("onnx/".length);
        return findModel(id) ? [id] : [];
      }),
    ),
  ];
}

export default definePluginEntry({
  id: "onnx",
  name: "ONNX",
  description: "Local typed decisions using ONNX classifiers",
  configSchema: { jsonSchema: { ...ConfigSchema } },
  register(api) {
    if (!api.runtimeSource) {
      throw new Error("ONNX requires runtime entrypoint metadata from its OpenClaw host.");
    }
    const workerUrl = resolveRuntimeWorkerUrl(
      createPluginRuntimeProcessEntrypoint("onnxInference", pathToFileURL(api.runtimeSource).href),
    );
    const config = resolveOnnxConfig(api.pluginConfig, api.resolvePath);
    const client = new InferenceWorkerClient({ workerUrl, config });
    api.registerDecisionProvider(
      createPreparedOnnxProvider(client, (message) => api.logger.warn(message)),
    );
    let embeddings: ReturnType<typeof startLocalEmbeddings> | undefined;
    const stopEmbeddings = async () => {
      await embeddings?.stop();
      embeddings = undefined;
    };
    api.registerGatewayMethod(
      "onnx.embeddings.status",
      ({ respond }) => respond(true, { state: embeddings?.status() ?? "off" }),
      { scope: "operator.admin" },
    );
    api.registerService({
      id: "onnx-embeddings",
      reload: { configPrefixes: ["agents.defaults.experimental.localEmbeddings"] },
      async start(context) {
        if (!context.config.agents?.defaults?.experimental?.localEmbeddings) {
          return;
        }
        const module = await import("./src/embeddings.js");
        if (!api.lifecycle.signal?.aborted) {
          embeddings = module.startLocalEmbeddings(
            new InferenceWorkerClient({ workerUrl, config }),
            config.modelDir,
            (error) => context.serviceHealth?.reportFailure(error),
          );
        }
      },
      stop: stopEmbeddings,
    });
    api.lifecycle.onDispose?.(stopEmbeddings);
    api.registerService({
      id: "onnx-worker",
      async start(context) {
        const models = selectedModels(context.config).slice(0, config.maxLoadedModels);
        if (models.length === 0) {
          return;
        }
        try {
          await client.warm(
            models,
            AbortSignal.any([
              AbortSignal.timeout(120_000),
              ...(api.lifecycle.signal ? [api.lifecycle.signal] : []),
            ]),
          );
        } catch {
          context.logger.warn(
            "ONNX models are not ready. Run openclaw onnx models and verify/download the selected artifacts.",
          );
        }
      },
      stop: () => client.stop(),
    });
    api.lifecycle.onDispose?.(() => client.stop());
    api.registerCli(
      async (context) => {
        const { registerOnnxCli } = await import("./src/cli.js");
        registerOnnxCli(context, config, workerUrl, api.resolvePath);
      },
      {
        descriptors: [
          { name: "onnx", description: "Manage local ONNX decision models", hasSubcommands: true },
        ],
      },
    );
  },
});
