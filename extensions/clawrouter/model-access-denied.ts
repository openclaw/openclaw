import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  mapAssistantMessageStream,
  transformProviderStreamMessages,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { normalizeClawRouterRootUrl } from "./base-url.js";
import { CLAWROUTER_MODEL_ACCESS_DENIED_CODE } from "./model-access-denied-code.js";

const RECENT_SUCCESS_MS = 15 * 60_000;
const MAX_CREDENTIALS = 256;
type Success = { modelId: string; at: number };
// Only the two latest distinct models can affect a sibling lookup. Never retain keys.
const successes = new Map<string, Success[]>();

// The Google SDK does not send onResponse for GenerateContent. It projects an
// empty HTTP body as a JSON string containing only the status and an empty message.
const EMPTY_GOOGLE_403 =
  /^403:\s*\{"error":\{"message":"","code":403,"status":"(?:Forbidden)?"\}\}$/iu;
const EMPTY_HTTP_403 = /^403(?: status code \(no body\)|:\s*(?:forbidden)?)?$/iu;

export function observeClawRouterModelAccess(params: {
  stream: StreamFn;
  model: Parameters<StreamFn>[0];
  modelId: string;
  context: Parameters<StreamFn>[1];
  options: Parameters<StreamFn>[2];
  credentialDigest: string;
}): ReturnType<StreamFn> {
  const { stream, model, modelId, context, options, credentialDigest } = params;
  let status: number | undefined;
  const response = stream(model, context, {
    ...options,
    onResponse: (metadata, responseModel) => {
      status = metadata.status;
      return options?.onResponse?.(metadata, responseModel);
    },
  });
  return mapAssistantMessageStream(response, (output) =>
    observeClawRouterResponse({
      response: output,
      api: model.api,
      baseUrl: model.baseUrl,
      modelId,
      credentialDigest,
      getStatus: () => status,
    }),
  );
}

export function observeClawRouterResponse({
  response: output,
  api,
  baseUrl,
  modelId,
  credentialDigest,
  getStatus,
}: {
  response: Awaited<ReturnType<StreamFn>>;
  api: Parameters<StreamFn>[0]["api"];
  baseUrl: string;
  modelId: string;
  credentialDigest: string;
  getStatus?: () => number | undefined;
}): Awaited<ReturnType<StreamFn>> {
  const root = normalizeClawRouterRootUrl(baseUrl.split("/v1/native/", 1)[0]);
  const identity = JSON.stringify([root, credentialDigest]);
  void output.result().then(
    (message) => {
      const status = getStatus?.();
      if (
        (status !== undefined && (status < 200 || status >= 300)) ||
        message.stopReason === "error" ||
        message.stopReason === "aborted"
      ) {
        return;
      }
      const previous = successes.get(identity)?.find((entry) => entry.modelId !== modelId);
      const current = { modelId, at: performance.now() };
      successes.delete(identity);
      successes.set(identity, previous ? [current, previous] : [current]);
      const oldest = successes.keys().next().value;
      if (successes.size > MAX_CREDENTIALS && oldest !== undefined) {
        successes.delete(oldest);
      }
    },
    () => undefined,
  );
  return transformProviderStreamMessages(
    output,
    (message) => {
      if (message.stopReason !== "error") {
        return;
      }
      const status = getStatus?.();
      if ((status ?? Number(message.errorCode)) === 401) {
        successes.delete(identity);
        return;
      }
      if (
        (status ?? Number(message.errorCode)) !== 403 ||
        message.errorBody ||
        (message.errorCode && message.errorCode !== "403") ||
        message.errorType ||
        !(
          EMPTY_HTTP_403.test(message.errorMessage?.trim() ?? "") ||
          (api === "google-generative-ai" &&
            EMPTY_GOOGLE_403.test(message.errorMessage?.trim() ?? ""))
        )
      ) {
        return;
      }
      const now = performance.now();
      if (
        successes
          .get(identity)
          ?.some((entry) => entry.modelId !== modelId && now - entry.at < RECENT_SUCCESS_MS)
      ) {
        message.errorCode = CLAWROUTER_MODEL_ACCESS_DENIED_CODE;
      }
    },
    { includeError: true },
  );
}
