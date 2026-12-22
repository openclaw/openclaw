import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  streamSimple,
  type AssistantMessage,
  type Context,
  type Model,
  type Tool,
} from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { extractNonEmptyAssistantText, isLiveTestEnabled } from "openclaw/plugin-sdk/test-live";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
  makeTextToolResult,
  makeUserMessage,
} from "../test-support/message-fixtures.test-support.js";
import plugin from "./index.js";
import { buildKimiCodingProvider, normalizeKimiCodingModelId } from "./provider-catalog.js";

const describeLive =
  isLiveTestEnabled() && process.env.KIMI_API_KEY?.trim() ? describe : describe.skip;

async function collectDoneMessage(stream: ReturnType<StreamFn>): Promise<AssistantMessage> {
  let doneMessage: AssistantMessage | undefined;
  for await (const event of await stream) {
    if (event.type === "error") {
      throw new Error(event.error?.errorMessage || "Kimi live request failed");
    }
    if (event.type === "done") {
      doneMessage = event.message;
    }
  }
  if (!doneMessage) {
    throw new Error("Kimi live stream ended without a done message");
  }
  return doneMessage;
}

type LiveModelId = "k3" | "k3-256k" | "k3.2-flash" | "kimi-for-coding";

function resolveModel(modelId: LiveModelId): Model<"anthropic-messages"> {
  const provider = buildKimiCodingProvider();
  const normalizedModelId = normalizeKimiCodingModelId(modelId);
  const definition = provider.models.find((model) => model.id === normalizedModelId);
  if (!definition) {
    throw new Error(`Missing model ${modelId}`);
  }
  return {
    provider: "kimi",
    baseUrl: provider.baseUrl,
    headers: provider.headers,
    ...definition,
    api: "anthropic-messages",
  } as Model<"anthropic-messages">;
}

function countContentChars(message: AssistantMessage, type: "text" | "thinking"): number {
  return message.content.reduce((total, block) => {
    if (type === "text" && block.type === "text") {
      return total + block.text.length;
    }
    if (type === "thinking" && block.type === "thinking") {
      return total + block.thinking.length;
    }
    return total;
  }, 0);
}

async function runReasoningScenario(params: {
  modelId: LiveModelId;
  thinkingLevel: "off" | "low" | "adaptive" | "max";
}): Promise<AssistantMessage> {
  const registered = await registerSingleProviderPlugin(plugin);
  const wrapped = registered.wrapStreamFn?.({
    provider: "kimi",
    modelId: params.modelId,
    thinkingLevel: params.thinkingLevel,
    extraParams: { thinking: params.thinkingLevel === "off" ? "off" : "enabled" },
    streamFn: streamSimple,
  } as never);
  if (!wrapped) {
    throw new Error("Missing Kimi stream wrapper");
  }

  const context: Context = {
    messages: [makeUserMessage("Reply with exactly LIVE_OK and no punctuation.", Date.now())],
  };
  return collectDoneMessage(
    wrapped(resolveModel(params.modelId), context, {
      apiKey: process.env.KIMI_API_KEY?.trim() ?? "",
      maxTokens: 4096,
    }),
  );
}

describeLive("Kimi Code K3 reasoning live", () => {
  it.each(["k3", "k3-256k"] as const)(
    "%s honors off and max reasoning",
    async (modelId) => {
      const off = await runReasoningScenario({ modelId, thinkingLevel: "off" });
      expect(countContentChars(off, "thinking")).toBe(0);
      expect(countContentChars(off, "text")).toBeGreaterThan(0);

      const max = await runReasoningScenario({ modelId, thinkingLevel: "max" });
      expect(countContentChars(max, "thinking")).toBeGreaterThan(0);
      expect(countContentChars(max, "text")).toBeGreaterThan(0);
    },
    180_000,
  );

  it.each(["off", "low", "adaptive", "max"] as const)(
    "k3.2-flash keeps thinking on for %s",
    async (thinkingLevel) => {
      const message = await runReasoningScenario({ modelId: "k3.2-flash", thinkingLevel });
      expect(message.responseModel).toBe("k3.2-flash");
      expect(countContentChars(message, "thinking")).toBeGreaterThan(0);
      expect(extractNonEmptyAssistantText(message.content)).toBe("LIVE_OK");
    },
    180_000,
  );

  it.each(["low", "adaptive", "max"] as const)(
    "kimi-for-coding keeps reasoning out of the reply at %s",
    async (thinkingLevel) => {
      const message = await runReasoningScenario({ modelId: "kimi-for-coding", thinkingLevel });
      expect(message.responseModel).toBe("kimi-for-coding");
      expect(countContentChars(message, "thinking")).toBeGreaterThan(0);
      expect(extractNonEmptyAssistantText(message.content)).toBe("LIVE_OK");
    },
    180_000,
  );

  it.each(["k3.2-flash", "kimi-for-coding"] as const)(
    "%s keeps thinking on for OpenAI-compatible simple completions",
    async (modelId) => {
      const registered = await registerSingleProviderPlugin(plugin);
      const model = {
        ...resolveModel(modelId),
        api: "openai-completions",
        baseUrl: "https://api.kimi.com/coding/v1",
      } as Model;
      const wrapped = registered.wrapSimpleCompletionStreamFn?.({
        provider: "kimi",
        modelId,
        model,
        streamFn: streamSimple,
      } as never);
      if (!wrapped) {
        throw new Error("Missing Kimi simple completion wrapper");
      }
      const message = await collectDoneMessage(
        wrapped(
          model,
          {
            messages: [
              makeUserMessage(
                "How many integers from 1 to 300 are divisible by 4 or 6 but not by 9? Reply with only the number.",
                Date.now(),
              ),
            ],
          },
          { apiKey: process.env.KIMI_API_KEY?.trim() ?? "", maxTokens: 16_000 },
        ),
      );
      expect(countContentChars(message, "thinking")).toBeGreaterThan(0);
      expect(extractNonEmptyAssistantText(message.content)).toBe("84");
    },
    180_000,
  );

  it.each(["low", "adaptive"] as const)(
    "k3 accepts %s reasoning",
    async (thinkingLevel) => {
      const message = await runReasoningScenario({ modelId: "k3", thinkingLevel });
      expect(countContentChars(message, "thinking")).toBeGreaterThan(0);
      expect(countContentChars(message, "text")).toBeGreaterThan(0);
    },
    180_000,
  );

  it.each(["k3", "k3.2-flash", "kimi-for-coding"] as const)(
    "preserves reasoning across a %s tool-result replay",
    async (modelId) => {
      const registered = await registerSingleProviderPlugin(plugin);
      const wrapped = registered.wrapStreamFn?.({
        provider: "kimi",
        modelId,
        thinkingLevel: "max",
        streamFn: streamSimple,
      } as never);
      if (!wrapped) {
        throw new Error("Missing Kimi stream wrapper");
      }

      const sourcePath = "src/retry-delay.ts";
      const source =
        "export function retryDelayMs(attempt: number): number {\n" +
        "  return Math.min(250 * 2 ** attempt, 4000);\n" +
        "}\n";
      const tool: Tool = {
        name: "read_file",
        description: "Read a source file by its relative path.",
        parameters: Type.Object({ path: Type.String() }, { additionalProperties: false }),
      };
      const firstUser = makeUserMessage(
        `Read ${sourcePath} with read_file and determine what retryDelayMs(3) returns. ` +
          "Read the implementation before answering, then return only the numeric result.",
        Date.now(),
      );
      const model = resolveModel(modelId);
      const options = { apiKey: process.env.KIMI_API_KEY?.trim() ?? "", maxTokens: 4096 };
      const first = await collectDoneMessage(
        wrapped(model, { messages: [firstUser], tools: [tool] }, options),
      );
      expect(countContentChars(first, "thinking")).toBeGreaterThan(0);
      const toolCall = first.content.find((block) => block.type === "toolCall");
      if (!toolCall || toolCall.type !== "toolCall") {
        throw new Error(`${modelId} did not read the source file: ${first.stopReason}`);
      }
      expect(toolCall.name).toBe("read_file");
      expect(toolCall.arguments).toEqual({ path: sourcePath });

      const second = await collectDoneMessage(
        wrapped(
          model,
          {
            messages: [
              firstUser,
              first,
              makeTextToolResult(toolCall.id, toolCall.name, source, false, Date.now()),
            ],
            tools: [tool],
          },
          options,
        ),
      );
      expect(extractNonEmptyAssistantText(second.content)).toBe("2000");
    },
    180_000,
  );
});
