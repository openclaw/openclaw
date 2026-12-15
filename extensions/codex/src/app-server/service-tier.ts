import {
  resolveRequestSpeed,
  resolveSupportedRequestSpeeds,
  isUnsupportedRequestSpeed,
  runWithSpeedFallback,
  type SpeedFallback,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CodexAppServerClient } from "./client.js";
import { listAllCodexAppServerModels } from "./models.js";
import type { CodexServiceTier } from "./protocol.js";
import {
  CodexAppServerScopedRequestRejectedError,
  requestCodexAppServerClientJson,
} from "./request.js";
import { CODEX_RESPONSES_OAUTH_PROVIDER } from "./responses-oauth.js";
import { CodexAppServerRpcError } from "./rpc-error.js";

export async function resolveCodexUltrafastServiceTier(params: {
  enabled: boolean;
  requestedSpeed?: "ultrafast" | "fast";
  onSupportedServiceTiers?: (tiers: readonly string[]) => void;
  serviceTier?: CodexServiceTier | null;
  model?: string;
  modelProvider?: string;
  client: CodexAppServerClient;
  timeoutMs: number;
  signal: AbortSignal;
  assertCurrent: () => void;
  config?: Parameters<typeof requestCodexAppServerClientJson>[0]["config"];
}): Promise<CodexServiceTier | null | undefined> {
  if (
    !params.enabled ||
    (params.modelProvider !== "openai" &&
      params.modelProvider !== CODEX_RESPONSES_OAUTH_PROVIDER) ||
    !params.model
  ) {
    return params.serviceTier;
  }
  params.signal.throwIfAborted();
  params.assertCurrent();
  const deadline = performance.now() + params.timeoutMs;
  try {
    const catalog = await listAllCodexAppServerModels({
      includeHidden: true,
      request: (request) => {
        const timeoutMs = deadline - performance.now();
        if (timeoutMs <= 0) {
          throw new Error("Codex Ultrafast catalog deadline exceeded");
        }
        return requestCodexAppServerClientJson({
          ...request,
          client: params.client,
          signal: params.signal,
          assertCurrent: params.assertCurrent,
          timeoutMs,
          config: params.config,
        });
      },
    });
    params.signal.throwIfAborted();
    params.assertCurrent();
    const model = catalog.models.find((entry) => entry.model === params.model);
    if (!model?.serviceTiers) {
      return params.serviceTier;
    }
    params.onSupportedServiceTiers?.(model.serviceTiers);
    const selected = resolveRequestSpeed(
      params.requestedSpeed ?? "ultrafast",
      resolveSupportedRequestSpeeds({ serviceTiers: model.serviceTiers }),
    );
    return selected === "ultrafast" ? "ultrafast" : selected === "fast" ? "priority" : null;
  } catch (error) {
    params.signal.throwIfAborted();
    params.assertCurrent();
    if (error instanceof CodexAppServerScopedRequestRejectedError) {
      throw error;
    }
    return params.serviceTier;
  }
}

export async function requestCodexWithSpeedFallback<T>(params: {
  requested: "ultrafast" | "fast";
  preparedTier: CodexServiceTier | null | undefined;
  supportedServiceTiers?: readonly string[];
  provider: string;
  model: string;
  signal: AbortSignal;
  onFallback?: (fallback: SpeedFallback) => void | Promise<void>;
  request: (tier: "ultrafast" | "priority" | null) => Promise<T>;
}): Promise<T> {
  const initial =
    params.preparedTier === "ultrafast"
      ? "ultrafast"
      : params.preparedTier === "priority"
        ? "fast"
        : "standard";
  const candidates = resolveSupportedRequestSpeeds({
    serviceTiers:
      initial === "ultrafast"
        ? ["ultrafast", "priority", "default"]
        : initial === "fast"
          ? ["priority", "default"]
          : ["default"],
  });
  const advertised = resolveSupportedRequestSpeeds({ serviceTiers: params.supportedServiceTiers });
  return runWithSpeedFallback({
    ...params,
    onFallback: async (notice) => {
      try {
        await params.onFallback?.(notice);
      } catch {
        embeddedAgentLog.warn("Speed fallback notice delivery failed.");
      }
    },
    supported: candidates?.filter((speed) => advertised?.includes(speed) !== false),
    isRejection: (error, speed) =>
      error instanceof CodexAppServerRpcError &&
      error.method === "turn/start" &&
      isUnsupportedRequestSpeed(error, speed),
    run: (speed) =>
      params.request(speed === "ultrafast" ? "ultrafast" : speed === "fast" ? "priority" : null),
  });
}
