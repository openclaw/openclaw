import { realpathSync } from "node:fs";
import { resolveRuntimeContextWindow } from "../agents/defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { NODE_WORKER_INFERENCE_SETUP_ERROR } from "../infra/node-runner-inventory.js";
import type { WorkerLaunchDescriptor } from "../worker/launch-descriptor.js";
import type { NativeInferenceStartup } from "../worker/native-inference-startup.js";
import type { NativeRuntimeModel } from "../worker/native-runtime-config.js";

type NodeWorkerNativeInferenceModel = {
  model: NativeRuntimeModel;
  credential: string;
};

export type NodeWorkerNativeInferenceSnapshot = {
  models: ReadonlyMap<string, NodeWorkerNativeInferenceModel>;
};

export async function snapshotNodeWorkerNativeInference(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<NodeWorkerNativeInferenceSnapshot | undefined> {
  if (platform === "win32") {
    return undefined;
  }
  const providers = Object.entries(config.models?.providers ?? {}).filter(
    ([, provider]) => provider.models?.length,
  );
  if (providers.length === 0) {
    return undefined;
  }
  const {
    NativeRuntimeModelSchema,
    nativeRuntimeModelUnsupportedReason,
    resolveConfiguredProviderDefaultApi,
    resolveManagedSecretRefRuntimeProviderAuth,
    resolveUsableCustomProviderApiKey,
  } = await import("./node-worker-native-inference.runtime.js");
  const models = new Map<string, NodeWorkerNativeInferenceModel>();
  for (const [providerId, provider] of providers) {
    const credential =
      resolveManagedSecretRefRuntimeProviderAuth({ cfg: config, provider: providerId })?.apiKey ??
      resolveUsableCustomProviderApiKey({ cfg: config, provider: providerId, env })?.apiKey;
    if (!credential?.trim()) {
      continue;
    }
    const providerApi =
      provider.api ??
      resolveConfiguredProviderDefaultApi({
        provider: providerId,
        providerConfig: provider,
        cfg: config,
      });
    for (const configured of provider.models) {
      const headers = { ...provider.headers, ...configured.headers };
      const parsed = NativeRuntimeModelSchema.safeParse({
        provider: providerId,
        id: configured.id,
        api: configured.api ?? providerApi,
        baseUrl: configured.baseUrl ?? provider.baseUrl,
        name: configured.name,
        contextWindow: resolveRuntimeContextWindow(configured),
        maxTokens: configured.maxTokens,
        reasoning: configured.reasoning,
        thinkingLevelMap: configured.thinkingLevelMap,
        cost: {
          input: configured.cost.input,
          output: configured.cost.output,
          cacheRead: configured.cost.cacheRead,
          cacheWrite: configured.cost.cacheWrite,
          ...(configured.cost.unpriced?.length ? { unpriced: configured.cost.unpriced } : {}),
        },
        input: configured.input,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      });
      if (!parsed.success) {
        continue;
      }
      if (nativeRuntimeModelUnsupportedReason(parsed.data.api, credential)) {
        continue;
      }
      models.set(`${parsed.data.provider}/${parsed.data.id}`, {
        model: parsed.data,
        credential,
      });
    }
  }
  return models.size > 0 ? { models } : undefined;
}

export function resolveNodeWorkerNativeInferenceWorkspace(
  snapshot: NodeWorkerNativeInferenceSnapshot | undefined,
  descriptor: WorkerLaunchDescriptor,
): string {
  if (!snapshot) {
    throw new Error(NODE_WORKER_INFERENCE_SETUP_ERROR);
  }
  const ref = `${descriptor.assignment.modelRef.provider}/${descriptor.assignment.modelRef.model}`;
  if (!snapshot.models.has(ref)) {
    throw new Error(
      `Worker-local inference model ${ref} is unavailable on this node. Configure it under ` +
        "models.providers with a usable credential in the node openclaw.json, then restart " +
        "the node host.",
    );
  }
  return realpathSync(descriptor.assignment.workspaceDir);
}

export function projectNodeWorkerNativeInference(
  snapshot: NodeWorkerNativeInferenceSnapshot,
  descriptor: WorkerLaunchDescriptor,
): NativeInferenceStartup {
  const workspace = resolveNodeWorkerNativeInferenceWorkspace(snapshot, descriptor);
  return {
    config: {
      models: [...snapshot.models.values()].map(({ model }) => model),
      workspace,
    },
    credentials: Object.fromEntries(
      [...snapshot.models.entries()].map(([modelRef, { credential }]) => [modelRef, credential]),
    ),
  };
}
