import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { checkpointText } from "../agents/sessions/compaction/checkpoint.test-support.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { buildOpenAiResponsesTestModel } from "./test-openai-responses-model.js";

const SUMMARY_REQUEST = "Write the context checkpoint for this session now.";
const SMALL_MODEL = "small-window-model";
const SMALL_WINDOW = 100_000;
const LONG_MESSAGES = 10;

const refused: Array<{ summary: boolean; tokens: number }> = [];
const accepted: Array<{ summary: boolean; body: string }> = [];
let smallModelRef = "";

const chat = createChatFixture("long-user-messages-compaction", {
  configure: (config, model) => {
    smallModelRef = `${model.providerId}/${SMALL_MODEL}`;
    return {
      ...config,
      agents: {
        ...config.agents,
        ownership: "explicit",
        defaults: {
          ...config.agents?.defaults,
          contextHandoff: { maxBytes: 0 },
          models: Object.fromEntries(
            [model.modelRef, smallModelRef].map((ref) => [
              ref,
              { params: { transport: "sse", openaiWsWarmup: false } },
            ]),
          ),
        },
        entries: { main: {} },
      },
      tools: { profile: "minimal" },
      models: {
        mode: "replace",
        providers: {
          [model.providerId]: {
            ...model.config,
            models: [
              buildOpenAiResponsesTestModel(model.modelId, 1_000_000, 4_096),
              buildOpenAiResponsesTestModel(SMALL_MODEL, SMALL_WINDOW, 4_096),
            ],
          },
        },
      },
    };
  },
  respond: async (body, _sessionId, response) => {
    const request = JSON.parse(body) as { model: string; input: unknown };
    const tokens = Math.ceil(body.length / 4);
    const summary = body.includes(SUMMARY_REQUEST);
    if (request.model === SMALL_MODEL) {
      if (tokens > SMALL_WINDOW) {
        refused.push({ summary, tokens });
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "context_length_exceeded",
              message:
                "Your input exceeds the context window of this model. Please adjust your input and try again.",
            },
          }),
        );
        return undefined;
      }
      accepted.push({ summary, body });
    }
    writeOpenAiResponsesText(response, {
      text: summary ? checkpointText({ Goal: "KEPT_BY_SUMMARY" }) : `Answer ${randomUUID()}.`,
      messageId: `msg_${randomUUID()}`,
      responseId: `resp_${randomUUID()}`,
      usage: { input_tokens: tokens, output_tokens: 20, total_tokens: tokens + 20 },
    });
    return undefined;
  },
});

afterEach(() => chat.close());

it("summarizes a chat whose long user messages exceed the model window", async () => {
  await chat.start();
  const sessionKey = "agent:main:long-user-messages";
  for (let index = 0; index < LONG_MESSAGES; index += 1) {
    await sendChatAndWait(
      chat.client,
      sessionKey,
      `Report ${index}: ${"status detail ".repeat(4_300)}End of report ${index}.`,
      60_000,
    );
  }
  await chat.client.request("sessions.patch", { key: sessionKey, model: smallModelRef });

  await sendChatAndWait(chat.client, sessionKey, "What changed since the first report?", 60_000);

  expect(refused.filter(({ summary }) => summary)).toEqual([]);
  const summaries = accepted.filter(({ summary }) => summary);
  expect(summaries).toHaveLength(1);
  const { input } = JSON.parse(summaries[0]!.body) as {
    input: Array<{ role?: string; content?: unknown }>;
  };
  const userMessages = input
    .filter(({ role }) => role === "user")
    .map(({ content }) => JSON.stringify(content))
    .filter((content) => !content.includes(SUMMARY_REQUEST));
  const report = (index: number) =>
    userMessages.find((content) => content.includes(`Report ${index}: `));
  expect(report(0)).toContain("characters omitted]");
  expect(report(0)).toContain("End of report 0.");
  expect(report(LONG_MESSAGES - 1)).toContain(`End of report ${LONG_MESSAGES - 1}.`);
  expect(accepted.at(-1)?.body).toContain("KEPT_BY_SUMMARY");
  expect(
    loadSessionEntry({
      agentId: "main",
      sessionKey,
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    })?.compactionCount,
  ).toBe(1);
}, 240_000);
