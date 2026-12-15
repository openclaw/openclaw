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
const PAST_FORMER_TTL_DELAY_MS = 6 * 60 * 1000;
const DELAYED_TIMEOUT_MS = PAST_FORMER_TTL_DELAY_MS + LIVE_TIMEOUT_MS;

function userMessage(text: string, timestamp: number) {
  return { role: "user" as const, content: text, timestamp };
}

function model(): Model<"openai-responses"> {
  return makeProviderModel("openai-responses", "openai", LIVE_MODEL_ID, {
    baseUrl: "https://api.openai.com/v1",
    contextWindow: 200_000,
  }) satisfies Model<"openai-responses">;
}

async function run(context: Context, sessionId: string): Promise<AssistantMessage> {
  const stream = await createOpenAIResponsesTransportStreamFn()(model(), context, {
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

async function runSecretRecallProof(
  sessionId: string,
  secretCode: string,
  gapMs: number,
): Promise<{ requests: Array<Record<string, unknown>> }> {
  const captured = await captureOpenAIResponses(async () => {
    const firstUser = userMessage(
      `This is an automated test. Remember this secret code: ${secretCode}. ` +
        "Do not reply with the code yet -- just reply with exactly: ack",
      1,
    );
    const first = await run({ messages: [firstUser], tools: [] }, sessionId);
    expect(first.stopReason).toBe("stop");

    if (gapMs > 0) {
      await new Promise((resolve) => {
        setTimeout(resolve, gapMs);
      });
    }

    const second = await run(
      {
        messages: [
          firstUser,
          first,
          userMessage("What was the secret code I gave you? Reply with exactly that code.", 2),
        ],
        tools: [],
      },
      sessionId,
    );
    expect(second.stopReason).toBe("stop");
    const secondText = second.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    expect(secondText).toContain(secretCode);
  });
  const requests = captured.requests;

  expect(requests).toHaveLength(2);
  expect(requests[0]).not.toHaveProperty("previous_response_id");
  expect(requests[1]).toHaveProperty("previous_response_id");
  expect(typeof requests[1]?.previous_response_id).toBe("string");
  expect((requests[1]?.previous_response_id as string | undefined)?.length).toBeGreaterThan(0);
  expect(requests[1]?.input).toEqual([
    {
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: "What was the secret code I gave you? Reply with exactly that code.",
        },
      ],
    },
  ]);
  expect(JSON.stringify(requests[1])).not.toContain(secretCode);
  return { requests };
}

describeLive(
  "HTTP continuation default TTL and capacity/byte-budget cache (real native api.openai.com)",
  () => {
    afterEach(() => {
      cleanupSessionResources();
    });

    it(
      "still reuses previous_response_id and trims input on turn 2 with the new cache code in place",
      async () => {
        await runSecretRecallProof("live-continuation-cache-default", "GRANITE-COMET-4471", 0);
      },
      LIVE_TIMEOUT_MS,
    );

    it(
      "survives a real gap past the former 5-minute idle TTL, proving the new 90-minute default actually matters",
      async () => {
        await runSecretRecallProof(
          "live-continuation-cache-past-former-ttl",
          "OBSIDIAN-FALCON-8823",
          PAST_FORMER_TTL_DELAY_MS,
        );
      },
      DELAYED_TIMEOUT_MS,
    );
  },
);
