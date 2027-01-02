import {
  omitNullRequestHeaders,
  type Model,
  type ModelRequestHeaders,
  type StreamFn,
} from "@openclaw/llm-core";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { racePromiseWithAbortSignal } from "../../../retry/src/index.js";
import { getEnvApiKey } from "../env-api-keys.js";
import { getAiTransportHost } from "../host.js";
import {
  isAnthropicOAuthApiKey,
  omitFoundryBearerCredentialHeaders,
  usesFoundryBearerAuth,
} from "../providers/anthropic-auth-headers.js";
import {
  buildAnthropicClaudeCodeIdentity,
  prepareClaudeNoPrefillRequestContext,
  supportsClaudeAdaptiveThinking,
} from "../providers/anthropic-model-contract.js";
import { redactDiagnosticText } from "../utils/credential-redaction.js";
import { resolveAnthropicBaseUrl, resolveAnthropicMessagesUrl } from "./anthropic-endpoint.js";
import {
  isDirectAnthropicModel,
  resolveAnthropicRequestCache,
  supportsAnthropicServerSideFallback,
} from "./anthropic-payload-policy.js";
import { runAnthropicStreamLifecycle } from "./anthropic-stream-lifecycle.js";
import {
  resolveAnthropicTransportOptions,
  type AnthropicTransportOptions,
} from "./anthropic-transport-options.js";
import { withRequestCompression } from "./compressed-request-fetch.js";
import { buildGuardedModelFetch } from "./host-policy.js";
import {
  preservesCanonicalMessagesPayload,
  withModelRequestBodyBytes,
} from "./model-request-body.js";
import { resolveOpencodeSessionHeaders } from "./session-affinity.js";
import {
  coalesceSseReadEvents,
  createWritableTransportEventStream,
  decodeSseFrames,
  iterateSseEvents,
  mergeTransportHeaders,
} from "./transport-stream-shared.js";
import {
  createAbortError as createNamedAbortError,
  readProviderErrorSnippet,
  resolveModelHeaderSentinels,
  streamFragmentError,
} from "./transport-utils.js";

const ANTHROPIC_MESSAGES_ERROR_BODY_MAX_CHARS = 400;
const ANTHROPIC_MESSAGES_SSE_PENDING_BUFFER_MAX_CHARS = 16 * 1024 * 1024;
type AnthropicTransportModel = Model<"anthropic-messages">;

export { resolveAnthropicMessagesUrl };

function withEffectiveAnthropicBaseUrl(model: AnthropicTransportModel): AnthropicTransportModel {
  const baseUrl = resolveAnthropicBaseUrl(model.baseUrl);
  return baseUrl === model.baseUrl ? model : { ...model, baseUrl };
}

function parseAnthropicSseEventData(data: string): Record<string, unknown> {
  try {
    return JSON.parse(data) as Record<string, unknown>;
  } catch (error) {
    throw streamFragmentError(error);
  }
}

type AnthropicSseTextDelta = Record<string, unknown> & {
  index: number;
  delta: { text: string };
};

const ignoredAnthropicFrame = Symbol("ignored Anthropic SSE frame");

function isAnthropicSseTextDelta(event: unknown): event is AnthropicSseTextDelta {
  if (
    !isRecord(event) ||
    event.type !== "content_block_delta" ||
    !Number.isSafeInteger(event.index)
  ) {
    return false;
  }
  const delta = event.delta;
  return (
    isRecord(delta) &&
    delta.type === "text_delta" &&
    typeof delta.text === "string" &&
    delta.reasoning_content === undefined
  );
}

async function* parseAnthropicSseBody(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<Record<string, unknown>> {
  const reader = body.getReader();
  let completed = false;
  const frames = decodeSseFrames(
    (frame, terminated) => {
      const data = (terminated ? frame : frame.trim())
        .split(/\r\n|\n|\r/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      return data && data !== "[DONE]" ? parseAnthropicSseEventData(data) : ignoredAnthropicFrame;
    },
    {
      max: ANTHROPIC_MESSAGES_SSE_PENDING_BUFFER_MAX_CHARS,
      unit: "characters",
      message: `Anthropic Messages SSE response exceeded max pending buffer size (${ANTHROPIC_MESSAGES_SSE_PENDING_BUFFER_MAX_CHARS} chars) without event boundary`,
    },
  );
  const events = coalesceSseReadEvents(frames, isAnthropicSseTextDelta, (previous, current) => {
    if (previous.index !== current.index) {
      return false;
    }
    previous.delta.text += current.delta.text;
    return true;
  });
  try {
    for await (const event of iterateSseEvents(async () => {
      const chunk = await (signal
        ? racePromiseWithAbortSignal(
            () =>
              reader.read().catch((error: unknown) => {
                throw toErrorObject(error, "Non-Error rejection");
              }),
            signal,
            (abortedSignal) => {
              const reason = abortedSignal.reason;
              if (reason instanceof Error) {
                return reason;
              }
              return createNamedAbortError(
                "Request was aborted",
                reason === undefined ? undefined : { cause: reason },
              );
            },
          )
        : reader.read());
      completed = chunk.done;
      return chunk;
    }, events)) {
      if (event !== ignoredAnthropicFrame) {
        yield event;
      }
    }
  } finally {
    if (!completed) {
      const cancellation = reader.cancel(signal?.reason).catch(() => undefined);
      if (signal?.aborted) {
        getAiTransportHost().observePendingProviderWork?.(cancellation);
      } else {
        await cancellation;
      }
    }
    reader.releaseLock();
  }
}

async function readAnthropicMessagesErrorBody(response: Response): Promise<unknown> {
  try {
    const text = (await readProviderErrorSnippet(response, "Anthropic Messages")) ?? "";
    try {
      return JSON.parse(text);
    } catch {
      const redacted = redactDiagnosticText(text.replace(/\s+/g, " "));
      return redacted.length > ANTHROPIC_MESSAGES_ERROR_BODY_MAX_CHARS
        ? `${truncateUtf16Safe(redacted, ANTHROPIC_MESSAGES_ERROR_BODY_MAX_CHARS)}…`
        : redacted;
    }
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message.startsWith("Anthropic Messages error response stalled:")
    ) {
      return error.message;
    }
    return "";
  }
}

export function createAnthropicMessagesTransportStreamFn(): StreamFn {
  return (rawModel, context, rawOptions) => {
    const model = withEffectiveAnthropicBaseUrl(rawModel as AnthropicTransportModel);
    const options = rawOptions as AnthropicTransportOptions | undefined;
    const { eventStream, stream } = createWritableTransportEventStream();
    void runAnthropicStreamLifecycle({
      model,
      stream,
      options,
      profile: "transport",
      prepare: () => {
        const apiKey = options?.apiKey ?? getEnvApiKey(model.provider) ?? "";
        if (!apiKey) {
          throw new Error(`No API key for provider: ${model.provider}`);
        }
        const transportOptions = resolveAnthropicTransportOptions(model, options, apiKey);
        const requestContext = prepareClaudeNoPrefillRequestContext(
          model,
          context,
          transportOptions,
        );
        const optionHeaders = resolveOpencodeSessionHeaders(model, transportOptions);
        const needsInterleavedBeta =
          (transportOptions.interleavedThinking ?? true) && !supportsClaudeAdaptiveThinking(model);
        const guardedFetch =
          /^kimi(?:-|$)/.test(normalizeLowercaseStringOrEmpty(model.provider ?? "")) &&
          transportOptions.thinkingEnabled === true
            ? buildGuardedModelFetch(model, undefined, { sanitizeSse: false })
            : buildGuardedModelFetch(model);
        const fetch = withModelRequestBodyBytes(options, withRequestCompression(guardedFetch), {
          canonicalProjection: preservesCanonicalMessagesPayload(options?.onPayload),
          forwardsToNativeFetch: guardedFetch === globalThis.fetch,
        });
        const copilot = model.provider === "github-copilot";
        const bearerAuth = copilot || usesFoundryBearerAuth(resolveModelHeaderSentinels(model));
        const isOAuthToken = !bearerAuth && isAnthropicOAuthApiKey(apiKey);
        let defaultHeaders: ModelRequestHeaders | undefined;
        let claudeCodeVersion: string | undefined;
        let directApiKeyBetaHeader: string | undefined;
        if (bearerAuth) {
          defaultHeaders = mergeTransportHeaders(
            {
              accept: "application/json",
              "anthropic-dangerous-direct-browser-access": "true",
              ...(needsInterleavedBeta
                ? { "anthropic-beta": "interleaved-thinking-2025-05-14" }
                : {}),
            },
            copilot ? model.headers : omitFoundryBearerCredentialHeaders(model.headers),
            copilot
              ? getAiTransportHost().buildCopilotDynamicHeaders(requestContext.messages)
              : undefined,
            optionHeaders,
          );
        } else {
          const betaFeatures = ["fine-grained-tool-streaming-2025-05-14"];
          if (needsInterleavedBeta) {
            betaFeatures.push("interleaved-thinking-2025-05-14");
          }
          const betaHeader = !isDirectAnthropicModel(model)
            ? undefined
            : isOAuthToken
              ? `claude-code-20250219,oauth-2025-04-20,${betaFeatures.join(",")}`
              : betaFeatures.join(",");
          if (isOAuthToken) {
            const identity = buildAnthropicClaudeCodeIdentity(
              betaHeader,
              model.headers,
              optionHeaders,
            );
            defaultHeaders = identity.headers;
            claudeCodeVersion = identity.version;
          } else {
            defaultHeaders = mergeTransportHeaders(
              {
                accept: "application/json",
                "anthropic-dangerous-direct-browser-access": "true",
                ...(betaHeader ? { "anthropic-beta": betaHeader } : {}),
                ...(transportOptions.sessionId &&
                model.compat?.sendSessionAffinityHeaders === true &&
                resolveAnthropicRequestCache(model, transportOptions, "transport").cacheControl
                  ? { "x-session-affinity": transportOptions.sessionId }
                  : {}),
              },
              model.headers,
              optionHeaders,
              getAiTransportHost().resolveProviderRequestHeaders({
                provider: model.provider,
                api: model.api,
                baseUrl: model.baseUrl,
                model,
              }),
            );
            directApiKeyBetaHeader = isDirectAnthropicModel(model)
              ? (new Headers(omitNullRequestHeaders(defaultHeaders)).get("anthropic-beta") ?? "")
              : undefined;
          }
        }
        const url = resolveAnthropicMessagesUrl(model.baseUrl);
        return {
          context: requestContext,
          options: transportOptions,
          isOAuthToken,
          serverSideFallback: !isOAuthToken && supportsAnthropicServerSideFallback(model),
          claudeCodeVersion,
          directApiKeyBetaHeader,
          request: async (_body, requestHeaders, encodeBody) => {
            const headers = new Headers(
              omitNullRequestHeaders(
                mergeTransportHeaders(
                  {
                    "content-type": "application/json",
                    "anthropic-version": "2023-06-01",
                    ...(bearerAuth || isOAuthToken
                      ? { authorization: `Bearer ${apiKey}` }
                      : { "x-api-key": apiKey }),
                  },
                  defaultHeaders,
                ),
              ),
            );
            for (const [name, value] of Object.entries(requestHeaders ?? {})) {
              headers.set(name, value);
            }
            const response = await fetch(url, {
              method: "POST",
              headers,
              body: encodeBody(),
              signal: transportOptions.signal,
            });
            return {
              response,
              events: response.body
                ? parseAnthropicSseBody(response.body, transportOptions.signal)
                : [],
            };
          },
          checkResponse: async (response) => {
            if (!response.ok) {
              const errorBody = await readAnthropicMessagesErrorBody(response);
              throw Object.assign(new Error(`${response.status} status code (no body)`), {
                status: response.status,
                headers: response.headers,
                errorBody,
              });
            }
          },
        };
      },
    });
    return eventStream;
  };
}
