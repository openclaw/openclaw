import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Model } from "@openclaw/ai";
import type {
  WorkerModelEvent,
  WorkerModelObserver,
} from "../../packages/gateway-protocol/src/schema/worker-model-observation.js";

type Call = {
  api: string;
  configuredOrigin: string | null;
  configuredRoot: string;
  modelId: string;
  modelCallId: string;
  emit: WorkerModelObserver;
  attempts: number;
  finished: boolean;
};

const activeCall = new AsyncLocalStorage<Call>();

function isSafeGoogleModelId(id: string): boolean {
  return id.length > 0 && !id.includes("..") && !id.includes("?") && !id.includes("&");
}

// SDKs run HTTP retries below the model stream boundary. Bind the complete stream
// to one call so concurrent turns can never borrow another stream's call ID.
export function createNativeModelObservation(
  model: Pick<Model, "api" | "baseUrl" | "id">,
  observe: WorkerModelObserver,
) {
  const modelCallId = randomUUID();
  const configured = URL.parse(model.baseUrl);
  const emit = (event: WorkerModelEvent) => {
    try {
      observe(event);
    } catch {
      // Reporting is optional. A broken observer must never fail a provider request.
      process.emitWarning("Worker model observation could not be sent");
    }
  };
  const call: Call = {
    api: model.api,
    configuredOrigin: configured?.origin ?? null,
    configuredRoot: configured ? configured.pathname.replace(/\/+$/, "") : "",
    modelId: model.id,
    modelCallId,
    emit,
    attempts: 0,
    finished: false,
  };
  return {
    run(consume: () => Promise<void>) {
      emit({ modelCallId, stage: "started" });
      return activeCall.run(call, consume);
    },
    finish(stage: "succeeded" | "failed" | "cancelled") {
      call.finished = true;
      emit({ modelCallId, stage });
    },
  };
}

function isInferencePath(call: Call, target: URL): boolean {
  // Providers can normalize a trailing slash or insert a version in the path.
  // Compare the original origin and allowed route, never the raw base URL text.
  if (!call.configuredOrigin || target.origin !== call.configuredOrigin) {
    return false;
  }
  const root = call.configuredRoot;
  const pathname = target.pathname;
  if (pathname !== root && !pathname.startsWith(root + "/")) {
    return false;
  }
  const relative = pathname.slice(root.length);
  switch (call.api) {
    case "openai-completions":
      return relative === "/chat/completions";
    case "openai-responses":
      return relative === "/responses";
    case "anthropic-messages":
      // The SDK always appends /v1/messages. The direct transport reuses a versioned base.
      return relative === "/v1/messages" || (root.endsWith("/v1") && relative === "/messages");
    case "openai-chatgpt-responses":
      if (root.endsWith("/codex/responses")) {
        return relative === "";
      }
      return relative === (root.endsWith("/codex") ? "/responses" : "/codex/responses");
    case "mistral-conversations":
      return relative === "/v1/chat/completions";
    case "google-interactions":
      return (
        relative === "/interactions" ||
        (call.configuredOrigin === "https://generativelanguage.googleapis.com" &&
          root === "" &&
          relative === "/v1beta/interactions")
      );
    case "google-vertex": {
      // The Vertex SDK preserves resource names and expands bare or publisher/model IDs.
      // Match the selected resource exactly so probes and other models cannot add attempts.
      const id = call.modelId;
      if (!isSafeGoogleModelId(id)) {
        return false;
      }
      let resource: string;
      if (/^(?:projects|publishers|models|endpoints|tunedModels)\//.test(id)) {
        resource = id;
      } else {
        const parts = id.split("/");
        if (parts.length === 1) {
          resource = `publishers/google/models/${id}`;
        } else if (parts.length === 2 && parts[0] && parts[1]) {
          resource = `publishers/${parts[0]}/models/${parts[1]}`;
        } else {
          return false;
        }
      }
      const route = `/${resource}:streamGenerateContent`;
      return relative === route || relative === `/v1${route}`;
    }
    case "google-generative-ai": {
      const id = call.modelId;
      if (!isSafeGoogleModelId(id)) {
        return false;
      }
      const resource = /^(?:models|tunedModels)\//.test(id) ? id : `models/${id}`;
      const route = `/${resource}:streamGenerateContent`;
      const hasVersion = root.split("/").some((part) => /^v\d+(?:beta\d*)?$/.test(part));
      return relative === route || (!hasVersion && relative === `/v1beta${route}`);
    }
    default:
      return false;
  }
}

/** Observe only the admitted provider fetch. SDK probes, tools and other HTTP
 * traffic cannot create an attempt. Nothing reads the headers or request body. */
export function observeNativeModelFetch(
  target: URL,
  method: string,
  send: () => Promise<Response>,
): Promise<Response> {
  const call = activeCall.getStore();
  if (!call || call.finished || method.toUpperCase() !== "POST" || !isInferencePath(call, target)) {
    return send();
  }
  const attempt = ++call.attempts;
  const report = (result: { httpStatus: number } | { transportError: true }) => {
    if (!call.finished) {
      call.emit({ modelCallId: call.modelCallId, stage: "attempt", attempt, ...result });
    }
  };
  return (async () => {
    try {
      const response = await send();
      report({ httpStatus: response.status });
      return response;
    } catch (error) {
      report({ transportError: true });
      throw error;
    }
  })();
}
