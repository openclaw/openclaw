import type { AssistantMessage, Context, Model } from "@openclaw/llm-core";
import { afterEach, describe, expect, it } from "vitest";
import { writerState } from "../provider-state.test-support.js";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { cleanupSessionResources } from "../session-resources.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import { captureOpenAIResponses } from "./openai-responses-live-capture.test-support.js";

const LIVE = process.env.OPENCLAW_LIVE_TEST === "1";
const OPENAI_KEY = process.env.OPENAI_API_KEY ?? "";
const describeLive = LIVE && OPENAI_KEY ? describe : describe.skip;
const LIVE_MODEL_ID = process.env.OPENCLAW_LIVE_RESPONSES_MODEL || "gpt-5.6-luna";
const LIVE_TIMEOUT_MS = 120_000;

function userMessage(text: string, timestamp: number) {
  return { role: "user" as const, content: text, timestamp };
}

async function runTurn(
  model: Model<"openai-responses">,
  context: Context,
  sessionId: string,
): Promise<AssistantMessage> {
  const stream = await createOpenAIResponsesTransportStreamFn()(model, context, {
    apiKey: OPENAI_KEY,
    sessionId,
    ...writerState(sessionId),
    transport: "sse",
    reasoningEffort: "low",
    maxTokens: 256,
    onPayload: (payload: Record<string, unknown>) => ({ ...payload, store: true }),
  } as never);
  return stream.result();
}

describeLive("instructions-field default on the real native OpenAI Responses API", () => {
  afterEach(() => {
    cleanupSessionResources();
  });

  it(
    "carries the system prompt via top-level instructions and still continues via previous_response_id",
    async () => {
      const model: Model<"openai-responses"> = makeProviderModel(
        "openai-responses",
        "openai",
        LIVE_MODEL_ID,
        { baseUrl: "https://api.openai.com/v1", contextWindow: 200_000 },
      ) satisfies Model<"openai-responses">;

      const sessionId = "live-instructions-default-continuation";
      const secretCode = "GRANITE-ORBIT-4127";
      const firstUser = userMessage(
        `This is an automated test. Remember this secret code: ${secretCode}. ` +
          "Do not reply with the code yet -- just reply with exactly: ack",
        1,
      );

      const { result: first, requests: firstRequests } = await captureOpenAIResponses(() =>
        runTurn(
          model,
          { systemPrompt: "You are a terse test assistant.", messages: [firstUser], tools: [] },
          sessionId,
        ),
      );
      expect(first.stopReason).toBe("stop");
      expect(firstRequests).toHaveLength(1);
      expect(firstRequests[0]?.instructions).toBe("You are a terse test assistant.");
      expect(firstRequests[0]).not.toHaveProperty("previous_response_id");

      const { result: second, requests: secondRequests } = await captureOpenAIResponses(() =>
        runTurn(
          model,
          {
            systemPrompt: "You are a terse test assistant.",
            messages: [
              firstUser,
              first,
              userMessage("What was the secret code I gave you? Reply with exactly that code.", 2),
            ],
            tools: [],
          },
          sessionId,
        ),
      );
      expect(second.stopReason).toBe("stop");
      const secondText = second.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      expect(secondText).toContain(secretCode);
      expect(secondRequests).toHaveLength(1);
      expect(secondRequests[0]).toHaveProperty("previous_response_id");
      expect(typeof secondRequests[0]?.previous_response_id).toBe("string");
      const previousResponseId = secondRequests[0]?.previous_response_id as string | undefined;
      expect(previousResponseId?.length).toBeGreaterThan(0);
      expect(secondRequests[0]?.instructions).toBe("You are a terse test assistant.");
      const secondInput = secondRequests[0]?.input as Array<{ role?: string }> | undefined;
      expect(secondInput?.every((item) => item.role !== "system")).toBe(true);
      expect(secondInput).toHaveLength(1);
    },
    LIVE_TIMEOUT_MS,
  );
});
