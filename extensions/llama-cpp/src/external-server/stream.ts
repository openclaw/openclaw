import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { streamSimple } from "openclaw/plugin-sdk/llm";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  resolveOpenAICompletionsResponseFormat,
  setQwenChatTemplateThinking,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { createProviderWaitObserver } from "openclaw/plugin-sdk/provider-transport-runtime";
import { asRecord, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { LLAMA_CPP_SERVER, type LlamaServerIdentity } from "./defaults.js";

/** Maps shared structured-output requests to the shape accepted by older llama-server builds. */
function normalizeLlamaServerResponseFormat(
  payload: Record<string, unknown>,
  requestedResponseFormat: Record<string, unknown> | undefined,
  supportsJsonSchemaResponseFormat: boolean,
): void {
  const responseFormat = isRecord(payload.response_format)
    ? payload.response_format
    : supportsJsonSchemaResponseFormat
      ? requestedResponseFormat
      : resolveOpenAICompletionsResponseFormat(requestedResponseFormat, false);
  if (!responseFormat || responseFormat.type === "text") {
    return;
  }
  const schema =
    responseFormat.type === "json_schema"
      ? isRecord(responseFormat.json_schema)
        ? responseFormat.json_schema.schema
        : responseFormat.schema
      : responseFormat.type === "json_object"
        ? responseFormat.schema
        : responseFormat;
  if (isRecord(schema)) {
    payload.response_format = { type: "json_object", schema };
  }
}

/** Keeps the shared OpenAI transport and adjusts llama-server request compatibility. */
export function wrapLlamaServerStream(
  ctx: ProviderWrapStreamFnContext,
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
): StreamFn {
  const underlying = ctx.streamFn ?? streamSimple;
  return (model, context, options) => {
    if (model.provider !== server.id) {
      return underlying(model, context, options);
    }
    const onPayload = options?.onPayload;
    // /slots exposes running tasks, not request-correlated queue state.
    const wait = createProviderWaitObserver(options);
    try {
      const source = underlying(model, context, {
        ...options,
        onPayload: async (payload, requestModel) => {
          const customized = (await onPayload?.(payload, requestModel)) ?? payload;
          if (isRecord(customized)) {
            if ((options?.reasoning ?? ctx.thinkingLevel) === "off") {
              setQwenChatTemplateThinking(customized, false);
            }
            normalizeLlamaServerResponseFormat(
              customized,
              options?.responseFormat,
              asRecord(model.compat).supportsJsonSchemaResponseFormat !== false,
            );
          }
          wait.start();
          return customized;
        },
      });
      if (!options?.onProviderWait) {
        return source;
      }
      return Promise.resolve(source).then(
        (stream) => {
          void stream.result().then(wait.stop, wait.stop);
          return {
            async *[Symbol.asyncIterator]() {
              try {
                for await (const event of stream) {
                  wait.stop();
                  yield event;
                }
              } finally {
                wait.stop();
              }
            },
            result: () => stream.result(),
          };
        },
        (error: unknown) => {
          wait.stop();
          throw error;
        },
      );
    } catch (error) {
      wait.stop();
      throw error;
    }
  };
}
