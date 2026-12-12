import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { findNormalizedProviderKey } from "openclaw/plugin-sdk/provider-model-metadata";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { OLLAMA_DEFAULT_BASE_URL } from "./defaults.js";
import { readProviderBaseUrl } from "./provider-base-url.js";
import { resolveOllamaApiBase } from "./provider-models.js";

export const OLLAMA_PULL_START_METHOD = "ollama.pull.start";
export const OLLAMA_PULL_CANCEL_METHOD = "ollama.pull.cancel";
export const OLLAMA_PULL_PROGRESS_EVENT = "plugin.ollama.pull.progress";

// llmman and Ollama share the `/api/pull` stream, so one pull owner serves both. The llmman
// default mirrors extensions/llmman/index.ts; a configured provider baseUrl wins for either.
// Ollama ties a pull to its request, so closing the request stops the download. llmman starts
// the download on a worker that outlives its request (handle_pull in llmman's
// src/cmd/serve/ollama.rs), so closing the request only stops this Gateway from watching.
const PULL_SERVERS = {
  llmman: {
    label: "llmman",
    defaultBaseUrl: "http://127.0.0.1:17434/v1",
    cancelsServerWork: false,
  },
  ollama: { label: "Ollama", defaultBaseUrl: OLLAMA_DEFAULT_BASE_URL, cancelsServerWork: true },
} as const;

type PullProvider = keyof typeof PULL_SERVERS;

const MAX_MODEL_REF_LENGTH = 512;
const PROGRESS_INTERVAL_MS = 200;

function isPullProvider(value: unknown): value is PullProvider {
  return typeof value === "string" && Object.hasOwn(PULL_SERVERS, value);
}

function invalid(message: string) {
  return { code: "INVALID_REQUEST", message } as const;
}

/**
 * Registers the Control UI's "Pull a model" methods. A pull is one request that stays open
 * until the server finishes, so nothing outlives its caller: progress goes to the requesting
 * connection only, a dropped request or Gateway connection closes the request, and a pull
 * stays cancellable only by the connection that started it. Closing the request cancels the
 * download on Ollama ("cancelled"); on llmman it only stops watching ("detached").
 */
export function registerOllamaPullGatewayMethods(api: OpenClawPluginApi) {
  const active = new Map<string, { controller: AbortController; connId: string | undefined }>();

  api.registerGatewayMethod(
    OLLAMA_PULL_START_METHOD,
    async ({ params, client, context, signal, respond }) => {
      if (
        !isRecord(params) ||
        Object.keys(params).some((key) => key !== "pullId" && key !== "provider" && key !== "model")
      ) {
        respond(false, undefined, invalid("Send pullId, provider and model."));
        return undefined;
      }
      const pullId = typeof params.pullId === "string" ? params.pullId : "";
      const model = typeof params.model === "string" ? params.model.trim() : "";
      const provider = params.provider;
      if (!pullId || pullId.length > 128) {
        respond(false, undefined, invalid("pullId must be a non-empty string."));
        return undefined;
      }
      if (!isPullProvider(provider)) {
        respond(false, undefined, invalid("provider must be llmman or ollama."));
        return undefined;
      }
      if (!model || model.length > MAX_MODEL_REF_LENGTH || /[\s\p{Cc}]/u.test(model)) {
        respond(false, undefined, invalid("Enter a model reference without spaces."));
        return undefined;
      }
      if (active.has(pullId)) {
        respond(false, undefined, invalid("This pull is already running."));
        return undefined;
      }
      const server = PULL_SERVERS[provider];
      const providers = context.getRuntimeConfig().models?.providers;
      const configured = readProviderBaseUrl(
        providers?.[findNormalizedProviderKey(providers, provider) ?? provider],
      );
      const baseUrl = resolveOllamaApiBase(configured ?? server.defaultBaseUrl);

      const connId = client?.connId;
      const controller = new AbortController();
      // Admitted plugin methods outlive their WebSocket, so the connection signal is how a
      // dropped requester stops the download.
      const pullSignal = AbortSignal.any(
        [controller.signal, signal, client?.connectionSignal].filter(
          (candidate) => candidate !== undefined,
        ),
      );
      active.set(pullId, { controller, connId });
      const connIds = connId ? new Set([connId]) : undefined;
      let lastSentAt = 0;
      let lastStatus: string | undefined;
      try {
        // Setup code stays out of Gateway startup until someone pulls.
        const { pullOllamaModelCore } = await import("./setup-pull.js");
        const result = await pullOllamaModelCore({
          baseUrl,
          modelName: model,
          requestStream: true,
          serverLabel: server.label,
          auditContext: "ollama-pull.gateway",
          signal: pullSignal,
          onProgress: (progress) => {
            const now = Date.now();
            const done = progress.total !== undefined && progress.completed === progress.total;
            if (
              !connIds ||
              (progress.status === lastStatus &&
                !progress.notice &&
                !done &&
                now - lastSentAt < PROGRESS_INTERVAL_MS)
            ) {
              return;
            }
            lastSentAt = now;
            lastStatus = progress.status ?? lastStatus;
            context.broadcastToConnIds(
              OLLAMA_PULL_PROGRESS_EVENT,
              { pullId, ...progress },
              connIds,
            );
          },
        });
        if (result.ok) {
          return { outcome: "succeeded" as const, provider, model };
        }
        if (pullSignal.aborted) {
          return {
            outcome: server.cancelsServerWork ? ("cancelled" as const) : ("detached" as const),
            provider,
            model,
          };
        }
        return { outcome: "failed" as const, provider, model, message: result.message };
      } finally {
        active.delete(pullId);
      }
    },
    { scope: "operator.admin" },
  );

  api.registerGatewayMethod(
    OLLAMA_PULL_CANCEL_METHOD,
    ({ params, client }) => {
      const pullId = isRecord(params) && typeof params.pullId === "string" ? params.pullId : "";
      const entry = active.get(pullId);
      if (!entry || entry.connId !== client?.connId) {
        return { cancelled: false };
      }
      entry.controller.abort();
      return { cancelled: true };
    },
    { scope: "operator.admin" },
  );
}
