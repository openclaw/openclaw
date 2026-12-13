import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.js";
import { completeSimple } from "../llm/stream.js";
import type { Api, Model } from "../llm/types.js";
import { configFor, modelDefinition } from "./model-auth.fixtures.test-support.js";

export {
  createSingleUserPromptMessage,
  extractNonEmptyAssistantText,
  isLiveProfileKeyModeEnabled,
  isLiveTestEnabled,
  readLiveTestConfig,
} from "./live-test-config.js";

export type CompleteSimpleContent<TApi extends Api = Api> = Awaited<
  ReturnType<typeof completeSimple<TApi>>
>["content"];

export function useLiveTestRuntimeConfig(config: OpenClawConfig): Disposable {
  setRuntimeConfigSnapshot(config);
  return { [Symbol.dispose]: clearRuntimeConfigSnapshot };
}

export function resolveLiveCredentialPrecedence(
  provider: string,
  requireProfileKeys: boolean,
): "profile-first" | "env-first" {
  return requireProfileKeys || provider === "openai" ? "profile-first" : "env-first";
}

export function logLiveProgress(message: string): void {
  process.stderr.write(`[live] ${message}\n`);
}

export async function completeSimpleWithTimeout<TApi extends Api>(
  model: Model<TApi>,
  context: Parameters<typeof completeSimple<TApi>>[1],
  options: Parameters<typeof completeSimple<TApi>>[2],
  timeoutMs: number,
  timeoutMessage = `model call timed out after ${timeoutMs}ms`,
): Promise<Awaited<ReturnType<typeof completeSimple<TApi>>>> {
  const controller = new AbortController();
  const abortTimer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  abortTimer.unref?.();
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      completeSimple(model, context, {
        ...options,
        signal: controller.signal,
      }),
      new Promise<never>((_, reject) => {
        hardTimer = setTimeout(() => {
          reject(new Error(timeoutMessage));
        }, timeoutMs);
        hardTimer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(abortTimer);
    clearTimeout(hardTimer);
  }
}

export function createLiveResponsesConfig(
  modelId: string,
  workspaceDir: string,
  maxTokens: number,
): Pick<OpenClawConfig, "models" | "agents"> {
  return {
    ...configFor("openai", "https://api.openai.com/v1", {
      api: "openai-responses",
      auth: "api-key",
      timeoutSeconds: 90,
      models: [modelDefinition(modelId, { contextWindow: 200_000, maxTokens })],
    }),
    agents: {
      entries: { main: { workspace: workspaceDir } },
      defaults: {
        skipBootstrap: true,
        models: { [`openai/${modelId}`]: { params: { transport: "sse" } } },
      },
    },
  };
}

export function extractLiveResponseText(content: CompleteSimpleContent): string {
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text.trim())
    .join(" ")
    .trim();
}
