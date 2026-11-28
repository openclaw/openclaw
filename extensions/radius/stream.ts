import {
  createAssistantMessageEventStream,
  createToolArgumentPreviewSchedule,
  parseStreamingJson,
  type AssistantMessageEvent,
  type SimpleStreamOptions,
  type StreamFunction,
  type ToolCall,
  type Usage,
} from "openclaw/plugin-sdk/llm";
import { createProviderHttpError } from "openclaw/plugin-sdk/provider-http";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import {
  applyProviderPayloadHook,
  buildGuardedModelFetch,
  buildAssistantMessage,
  createEmptyTransportUsage,
  failTransportStream,
  notifyProviderHttpResponse,
  parseTerminalToolCallArguments,
  iterateSseFrames,
  mergeTransportHeaders,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

type RadiusStreamOptions = SimpleStreamOptions & {
  toolChoice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
};

const MAX_SSE_EVENT_BYTES = 16 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> {
  const parsed = asOptionalRecord(value);
  if (!parsed) {
    throw new Error("Invalid Radius stream event object");
  }
  return parsed;
}

function string(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Invalid Radius stream string");
  }
  return value;
}

function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("Invalid Radius usage value");
  }
  return value;
}

async function* readEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator {
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for await (const { frame } of iterateSseFrames(
      async () => {
        signal?.throwIfAborted();
        const chunk = await reader.read();
        signal?.throwIfAborted();
        return chunk;
      },
      {
        max: MAX_SSE_EVENT_BYTES,
        unit: "bytes",
        message: "Radius SSE event exceeds 16 MiB",
      },
    )) {
      const data = frame
        .split(/\r\n|\n|\r/u)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data && data !== "[DONE]") {
        yield JSON.parse(data);
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Radius speaks Pi's native message protocol, not an OpenAI-compatible API. */
export function createRadiusStreamFn(): StreamFunction<string, RadiusStreamOptions> {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const partial = buildAssistantMessage({
      model,
      content: [],
      usage: createEmptyTransportUsage(),
      stopReason: "stop",
    });
    const toolJson = new Map<number, ReturnType<typeof createToolArgumentPreviewSchedule>>();
    const convert = (raw: unknown): AssistantMessageEvent => {
      const event = record(raw);
      const type = string(event.type);
      if (type === "done" || type === "error") {
        const rawUsage = record(event.usage);
        const cost = record(rawUsage.cost);
        const input = number(rawUsage.input);
        const output = number(rawUsage.output);
        const cacheRead = number(rawUsage.cacheRead);
        const cacheWrite = number(rawUsage.cacheWrite);
        // An upstream context snapshot is the provider's own fact; otherwise Pi's usage splits
        // the measured prompt into uncached input and cache reads and writes.
        const upstream = asOptionalRecord(rawUsage.contextUsage);
        const promptTokens = input + cacheRead + cacheWrite;
        const contextUsage: Usage["contextUsage"] =
          upstream?.state === "unavailable"
            ? { state: "unavailable" }
            : upstream?.state === "available"
              ? {
                  state: "available",
                  promptTokens: number(upstream.promptTokens),
                  totalTokens: number(upstream.totalTokens),
                }
              : type === "done" && promptTokens > 0
                ? { state: "available", promptTokens, totalTokens: promptTokens + output }
                : { state: "unavailable" };
        partial.usage = {
          ...rawUsage,
          input,
          output,
          cacheRead,
          cacheWrite,
          totalTokens: number(rawUsage.totalTokens),
          contextUsage,
          cost: {
            ...cost,
            input: number(cost.input),
            output: number(cost.output),
            cacheRead: number(cost.cacheRead),
            cacheWrite: number(cost.cacheWrite),
            total: number(cost.total),
          },
        };
        if (event.responseId !== undefined) {
          partial.responseId = string(event.responseId);
        }
        const reason = event.reason;
        if (type === "done" && (reason === "stop" || reason === "length" || reason === "toolUse")) {
          if (toolJson.size > 0) {
            throw new Error("Radius stream ended with an unfinished tool call");
          }
          partial.stopReason = reason;
          return { type, reason, message: partial };
        }
        if (type === "error" && (reason === "error" || reason === "aborted")) {
          for (const block of partial.content) {
            if (block.type === "toolCall") {
              delete block.partialJson;
            }
          }
          partial.stopReason = reason;
          partial.errorMessage =
            event.errorMessage === undefined ? "Radius request failed" : string(event.errorMessage);
          return { type, reason, error: partial };
        }
        throw new Error("Invalid Radius terminal reason");
      }
      if (type === "start") {
        return { type, partial };
      }
      const contentIndex = event.contentIndex;
      if (
        typeof contentIndex !== "number" ||
        !Number.isSafeInteger(contentIndex) ||
        contentIndex < 0
      ) {
        throw new Error("Invalid Radius content index");
      }
      if (type === "text_start" || type === "thinking_start" || type === "toolcall_start") {
        if (contentIndex !== partial.content.length) {
          throw new Error("Out-of-order Radius content block");
        }
        if (type === "text_start") {
          partial.content.push({ type: "text", text: "" });
        } else if (type === "thinking_start") {
          partial.content.push({ type: "thinking", thinking: "" });
        } else {
          const toolCall: ToolCall = {
            type: "toolCall",
            id: string(event.id),
            name: string(event.toolName),
            arguments: {},
            partialJson: "",
          };
          partial.content.push(toolCall);
          toolJson.set(contentIndex, createToolArgumentPreviewSchedule());
        }
        return { type, contentIndex, partial };
      }
      const block = partial.content[contentIndex];
      switch (type) {
        case "text_delta": {
          if (block?.type !== "text") {
            break;
          }
          const delta = string(event.delta);
          block.text += delta;
          return { type, contentIndex, delta, partial };
        }
        case "text_end": {
          if (block?.type !== "text") {
            break;
          }
          block.text = string(event.content);
          if (event.contentSignature !== undefined) {
            block.textSignature = string(event.contentSignature);
          }
          return { type, contentIndex, content: block.text, partial };
        }
        case "thinking_delta": {
          if (block?.type !== "thinking") {
            break;
          }
          const delta = string(event.delta);
          block.thinking += delta;
          return { type, contentIndex, delta, partial };
        }
        case "thinking_end": {
          if (block?.type !== "thinking") {
            break;
          }
          block.thinking = string(event.content);
          if (event.contentSignature !== undefined) {
            block.thinkingSignature = string(event.contentSignature);
          }
          if (event.redacted !== undefined && typeof event.redacted !== "boolean") {
            throw new Error("Invalid Radius redacted thinking flag");
          }
          block.redacted = event.redacted;
          return { type, contentIndex, content: block.thinking, partial };
        }
        case "toolcall_delta": {
          const pending = toolJson.get(contentIndex);
          if (block?.type !== "toolCall" || !pending) {
            break;
          }
          const delta = string(event.delta);
          const partialJson = (block.partialJson ?? "") + delta;
          block.partialJson = partialJson;
          if (pending(partialJson.length)) {
            block.arguments = parseStreamingJson(partialJson);
          }
          return { type, contentIndex, delta, partial };
        }
        case "toolcall_end": {
          if (block?.type !== "toolCall" || !toolJson.has(contentIndex)) {
            break;
          }
          const call = record(event.toolCall);
          if (call.type !== "toolCall" || call.id !== block.id || call.name !== block.name) {
            throw new Error("Radius terminal tool call does not match its start");
          }
          block.arguments = parseTerminalToolCallArguments(call.arguments);
          delete block.partialJson;
          if (call.thoughtSignature !== undefined) {
            block.thoughtSignature = string(call.thoughtSignature);
          }
          toolJson.delete(contentIndex);
          return { type, contentIndex, toolCall: block, partial };
        }
      }
      throw new Error("Invalid Radius stream event or content block sequence");
    };
    void (async () => {
      let response: Response | undefined;
      try {
        if (!options?.apiKey) {
          throw new Error(
            "No Radius access token configured. Run openclaw models auth login --provider radius.",
          );
        }
        options.signal?.throwIfAborted();
        let payload: unknown = {
          model: model.id,
          context,
          options: {
            temperature: options.temperature,
            maxTokens: options.maxTokens,
            // Pi represents disabled reasoning by omitting the option.
            reasoning: options.reasoning === "off" ? undefined : options.reasoning,
            cacheRetention: options.cacheRetention,
            sessionId: options.sessionId,
            toolChoice: options.toolChoice,
          },
        };
        payload = await applyProviderPayloadHook(options, payload, model);
        options.signal?.throwIfAborted();
        const guardedFetch = buildGuardedModelFetch(model, options.timeoutMs, {
          sanitizeSse: false,
        });
        response = await guardedFetch(`${model.baseUrl.replace(/\/+$/u, "")}/messages`, {
          method: "POST",
          headers: omitNullRequestHeaders(
            mergeTransportHeaders(
              {
                authorization: `Bearer ${options.apiKey}`,
                accept: "text/event-stream",
                "content-type": "application/json",
              },
              model.headers,
              options.headers,
            ),
          ),
          body: JSON.stringify(payload),
          signal: options.signal,
        });
        await notifyProviderHttpResponse({ options, response, model });
        if (!response.ok) {
          throw await createProviderHttpError(response, "Radius request failed");
        }
        if (!response.body) {
          throw new Error("Radius response has no body");
        }
        for await (const raw of readEvents(response.body, options.signal)) {
          const event = convert(raw);
          stream.push(event);
          if (event.type === "done" || event.type === "error") {
            stream.end();
            return;
          }
        }
        throw new Error("Radius stream ended without a terminal event");
      } catch (error) {
        for (const block of partial.content) {
          if (block.type === "toolCall") {
            delete block.partialJson;
          }
        }
        failTransportStream({ stream, output: partial, signal: options?.signal, error });
      } finally {
        await response?.body?.cancel().catch(() => undefined);
      }
    })();
    return stream;
  };
}
