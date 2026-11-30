import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "openclaw/plugin-sdk/llm";
import {
  buildAssistantMessage,
  createEmptyTransportUsage,
  failTransportStream,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import type { WindowsAiHelper } from "./helper.js";

type Context = Parameters<StreamFn>[1];

function singleTurnPrompt(context: Context): string {
  const [message, ...rest] = context.messages;
  if (rest.length > 0 || message?.role !== "user") {
    throw new Error(
      "Windows AI answers one user message per request; choose another model for multi-turn conversations.",
    );
  }
  const parts = typeof message.content === "string" ? [message.content] : message.content;
  const texts: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") {
      texts.push(part);
    } else if (part.type === "text") {
      texts.push(part.text);
    } else {
      throw new Error("Windows AI accepts text only.");
    }
  }
  const prompt = texts.join("\n");
  if (!prompt.trim()) {
    throw new Error("Windows AI requires a non-empty text prompt.");
  }
  return prompt;
}

/** One bounded text turn; no tools, structured output, or output token limit. */
export function createWindowsAiStream(helper: Pick<WindowsAiHelper, "generate">): StreamFn {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = buildAssistantMessage({
      model,
      content: [],
      usage: createEmptyTransportUsage(),
      stopReason: "stop",
    });
    stream.push({ type: "start", partial: message });
    void (async () => {
      try {
        options?.signal?.throwIfAborted();
        if (context.tools?.length) {
          throw new Error("Windows AI cannot call tools; choose another model for tool use.");
        }
        if (options?.responseFormat) {
          throw new Error("Windows AI does not support structured responses.");
        }
        const text = await helper.generate(
          {
            prompt: singleTurnPrompt(context),
            system: context.systemPrompt,
            temperature: options?.temperature,
          },
          { signal: options?.signal },
        );
        if (text) {
          message.content.push({ type: "text", text });
          stream.push({ type: "text_start", contentIndex: 0, partial: message });
          stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
          stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
        }
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      } catch (error) {
        failTransportStream({ stream, output: message, error, signal: options?.signal });
      }
    })();
    return stream;
  };
}
