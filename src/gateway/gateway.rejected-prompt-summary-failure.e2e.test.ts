import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { checkpointText } from "../agents/sessions/compaction/checkpoint.test-support.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { buildOpenAiResponsesTestModel } from "./test-openai-responses-model.js";

const SUMMARY_REQUEST = "Write the context checkpoint for this session now.";
const DENSE_MODEL = "dense-text-model";
const FALLBACK_PROVIDER = "other-login";
const FALLBACK_MODEL = "fallback-text-model";
const WINDOW = 200_000;
const SIDE_REQUEST_CHARS = 10_000;
const NOTE = `${"note line ".repeat(600)}NOTE_END`;

const log: string[] = [];
const answered: string[] = [];
let denseModelRef = "";
let limit = 0;
let summaryWorks = false;
let toolSteps = 0;
let signInFails = false;
const rejectedKey = { code: "invalid_api_key", message: "Incorrect API key provided" };
let signInError: string | typeof rejectedKey = rejectedKey;
let replyFails = false;
let fallback = false;
let unavailableAfterAnswers = -1;
let compactionEnabled = true;
let rejection = "";
let workspace = "";

const chat = createChatFixture("rejected-prompt-summary-failure", {
  configure: (config, model) => {
    denseModelRef = `${model.providerId}/${DENSE_MODEL}`;
    workspace = config.agents?.defaults?.workspace ?? "";
    return {
      ...config,
      agents: {
        ...config.agents,
        ownership: "explicit",
        defaults: {
          ...config.agents?.defaults,
          ...(fallback
            ? {
                model: {
                  primary: denseModelRef,
                  fallbacks: [`${FALLBACK_PROVIDER}/${FALLBACK_MODEL}`],
                },
              }
            : {}),
          compaction: { ...config.agents?.defaults?.compaction, enabled: compactionEnabled },
          models: Object.fromEntries(
            [model.modelRef, denseModelRef].map((ref) => [
              ref,
              { params: { transport: "sse", openaiWsWarmup: false } },
            ]),
          ),
        },
        entries: { main: {} },
      },
      tools: { allow: ["read"], codeMode: { enabled: false } },
      models: {
        mode: "replace",
        providers: {
          [model.providerId]: {
            ...model.config,
            models: [
              buildOpenAiResponsesTestModel(model.modelId, 1_000_000, 4_096),
              buildOpenAiResponsesTestModel(DENSE_MODEL, WINDOW, 4_096),
            ],
          },
          [FALLBACK_PROVIDER]: {
            ...model.config,
            models: [buildOpenAiResponsesTestModel(FALLBACK_MODEL, 1_000_000, 4_096)],
          },
        },
      },
    };
  },
  respond: async (body, _sessionId, response) => {
    const { model } = JSON.parse(body) as { model: string };
    const summary = body.includes(SUMMARY_REQUEST);
    if (fallback && summary && model === DENSE_MODEL && signInFails) {
      log.push("summary unavailable");
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Service temporarily unavailable" } }));
      return undefined;
    }
    if (signInFails && (summary || replyFails || model === FALLBACK_MODEL)) {
      log.push(summary ? "summary sign-in failed" : "reply sign-in failed");
      response.writeHead(401, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: signInError,
        }),
      );
      return undefined;
    }
    if (model === DENSE_MODEL && body.length > SIDE_REQUEST_CHARS) {
      if (body.length > limit || (summary && !summaryWorks)) {
        if (!summary) {
          log.push("rejected");
        } else if (log.at(-1) !== "failed summary") {
          log.push("failed summary");
        }
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "context_length_exceeded",
              message: rejection,
            },
          }),
        );
        return undefined;
      }
      if (!summary && answered.length === unavailableAfterAnswers) {
        unavailableAfterAnswers = -1;
        log.push("unavailable");
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Service temporarily unavailable" } }));
        return undefined;
      }
      log.push(summary ? "summary" : "answer");
      if (!summary) {
        answered.push(body);
        if (toolSteps > 0) {
          toolSteps -= 1;
          const call = {
            type: "function_call",
            id: `fc_${randomUUID()}`,
            call_id: `call_${randomUUID()}`,
            name: "read",
            arguments: JSON.stringify({ path: "note.txt" }),
          };
          const events = [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: { ...call, arguments: "" },
            },
            {
              type: "response.function_call_arguments.done",
              output_index: 0,
              item_id: call.id,
              arguments: call.arguments,
            },
            { type: "response.output_item.done", output_index: 0, item: call },
            {
              type: "response.completed",
              response: {
                id: `resp_${randomUUID()}`,
                status: "completed",
                output: [call],
                usage: { input_tokens: 1_000, output_tokens: 20, total_tokens: 1_020 },
              },
            },
          ];
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
          return undefined;
        }
      }
    }
    writeOpenAiResponsesText(response, {
      text: summary ? checkpointText({ Goal: "KEPT_BY_SUMMARY" }) : `Answer ${randomUUID()}.`,
      messageId: `msg_${randomUUID()}`,
      responseId: `resp_${randomUUID()}`,
    });
    return undefined;
  },
  reset: () => {
    log.length = 0;
    answered.length = 0;
    summaryWorks = false;
    toolSteps = 0;
    signInFails = false;
    signInError = rejectedKey;
    replyFails = false;
    unavailableAfterAnswers = -1;
    rejection = "Your input exceeds the context window of this model.";
    limit = fallback ? 1_000_000 : 400_000;
  },
});

afterEach(async () => {
  compactionEnabled = true;
  fallback = false;
  await chat.close();
});

const sendAndFail = async (sessionKey: string, message: string) => {
  const { runId } = await chat.client.request<{ runId: string }>("chat.send", {
    sessionKey,
    message,
    deliver: false,
    idempotencyKey: randomUUID(),
  });
  const ended = await chat.client.request<{
    status: string;
    error?: string;
    terminalReply?: { text?: string };
  }>("agent.wait", { runId, timeoutMs: 90_000 }, { timeoutMs: 95_000 });
  expect(ended.status).toBe("error");
  return ended.terminalReply?.text ?? ended.error ?? "";
};

const buildLongChat = async (sessionKey: string, turns = 8) => {
  await chat.start();
  if (workspace) {
    await fs.writeFile(path.join(workspace, "note.txt"), NOTE);
  }
  for (let index = 0; index < turns; index += 1) {
    await sendChatAndWait(
      chat.client,
      sessionKey,
      `Report ${index}: ${"status detail ".repeat(4_000)}End of report ${index}.`,
      60_000,
    );
  }
  await chat.client.request("sessions.patch", { key: sessionKey, model: denseModelRef });
};

it("answers from a shortened copy when the provider rejects the chat and its summary fails", async () => {
  const sessionKey = "agent:main:rejected-prompt";
  await buildLongChat(sessionKey);

  await sendChatAndWait(chat.client, sessionKey, "What changed since the first report?", 90_000);

  expect(log).toEqual(["rejected", "failed summary", "answer"]);
  expect(answered.at(-1)).toContain("What changed since the first report?");
  expect(answered.at(-1)).toMatch(/characters omitted\]|\[Earlier messages omitted\.\]/u);
}, 240_000);

it("keeps the copy short through the tool steps of that turn", async () => {
  const sessionKey = "agent:main:rejected-prompt-tools";
  await buildLongChat(sessionKey);
  toolSteps = 2;

  await sendChatAndWait(chat.client, sessionKey, "Read the note twice.", 90_000);

  expect(log).toEqual(["rejected", "failed summary", "answer", "answer", "answer"]);
  expect(answered.at(-1)).toContain("Read the note twice.");
  expect(answered.at(-1)!.split("NOTE_END")).toHaveLength(3);
}, 240_000);

it("still summarizes the chat when the summary works", async () => {
  const sessionKey = "agent:main:rejected-prompt-summary";
  await buildLongChat(sessionKey);
  summaryWorks = true;

  await sendChatAndWait(chat.client, sessionKey, "What changed since the first report?", 90_000);

  expect(log.slice(0, 1)).toEqual(["rejected"]);
  expect(log.slice(-2)).toEqual(["summary", "answer"]);
  expect(answered.at(-1)).toContain("KEPT_BY_SUMMARY");
}, 240_000);

it("reports the failure when the shortened copy is rejected as well", async () => {
  const sessionKey = "agent:main:rejected-prompt-twice";
  await buildLongChat(sessionKey);
  limit = SIDE_REQUEST_CHARS;

  const error = await sendAndFail(sessionKey, "What changed since the first report?");

  expect(error).toMatch(/context|too large/iu);
  expect(log).toEqual(["rejected", "failed summary", "rejected"]);
}, 240_000);

it("keeps a long new message whole in the shortened copy", async () => {
  const sessionKey = "agent:main:rejected-prompt-long-message";
  await buildLongChat(sessionKey, 3);
  limit = 430_000;

  await sendChatAndWait(
    chat.client,
    sessionKey,
    `Newest: ${"status detail ".repeat(17_200)}End of newest.`,
    90_000,
  );

  expect(log).toEqual(["rejected", "failed summary", "answer"]);
  const sent = JSON.parse(answered.at(-1)!) as { input: unknown[] };
  const newest = sent.input
    .map((item) => JSON.stringify(item))
    .find((item) => item.includes("Newest: "));
  expect(newest).toContain("End of newest.");
  expect(newest).not.toContain("characters omitted]");
}, 240_000);

it("reports a failed sign-in instead of a chat that no longer fits", async () => {
  const sessionKey = "agent:main:rejected-prompt-sign-in";
  await buildLongChat(sessionKey);
  signInFails = true;
  rejection =
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 190000 tokens.";

  const error = await sendAndFail(sessionKey, "What changed since the first report?");

  expect(log).toContain("summary sign-in failed");
  expect(log.filter((entry) => entry !== "summary sign-in failed")).toEqual(["rejected"]);
  expect(error).toContain("Couldn't sign in to mock-openai.");
  expect(error).toContain("Open Models in the OpenClaw app to sign in again");
  expect(error).not.toMatch(/\/reset|no longer fits|context/iu);
}, 240_000);

it("says that the key has expired when it fails the summary", async () => {
  const sessionKey = "agent:main:rejected-prompt-expired-key";
  await buildLongChat(sessionKey);
  signInFails = true;
  signInError = { code: "api_key_expired", message: "Request denied" };
  rejection =
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 190000 tokens.";

  const error = await sendAndFail(sessionKey, "What changed since the first report?");

  expect(log).toContain("summary sign-in failed");
  expect(log.filter((entry) => entry !== "summary sign-in failed")).toEqual(["rejected"]);
  expect(error).toContain(
    "Your API key has expired. Create a new key with mock-openai and replace",
  );
  expect(error).not.toMatch(/sign in again|context/iu);
}, 240_000);

it("names the provider whose key expired in a reply", async () => {
  await chat.start();
  signInFails = true;
  replyFails = true;
  signInError = { code: "api_key_expired", message: "Request denied" };

  const error = await sendAndFail("agent:main:expired-key-reply", "Hello");

  expect(log).toContain("reply sign-in failed");
  expect(error).toContain("Create a new key with mock-openai and replace");
}, 240_000);

it.each(["summary", "reply"])(
  "points to the credential gateway when it has no key for the %s",
  async (failing) => {
    const sessionKey = `agent:main:gateway-key-missing-${failing}`;
    if (failing === "summary") {
      await buildLongChat(sessionKey);
      rejection =
        "This model's maximum context length is 128000 tokens. However, your messages resulted in 190000 tokens.";
    } else {
      await chat.start();
    }
    signInFails = true;
    replyFails = failing === "reply";
    signInError = "credential_not_found";

    const error = await sendAndFail(sessionKey, "What changed since the first report?");

    expect(log).toContain(`${failing} sign-in failed`);
    expect(error).toContain("The credential gateway couldn't find credentials");
    expect(error).not.toMatch(/sign in again|context/iu);
  },
  240_000,
);

it("names the login of the fallback provider whose summary failed", async () => {
  const sessionKey = "agent:main:rejected-prompt-fallback-sign-in";
  fallback = true;
  await buildLongChat(sessionKey);
  limit = 400_000;
  signInFails = true;

  const error = await sendAndFail(sessionKey, "What changed since the first report?");

  expect(log).toEqual(
    expect.arrayContaining([
      "summary unavailable",
      "summary sign-in failed",
      "reply sign-in failed",
    ]),
  );
  expect(error).toContain(FALLBACK_PROVIDER);
  expect(error).not.toMatch(/mock.?openai/iu);
  expect(error).toContain("Open Models in the OpenClaw app to sign in again");
}, 240_000);

it("fits the shortened copy to a smaller window named by the provider", async () => {
  const sessionKey = "agent:main:rejected-prompt-smaller-window";
  await buildLongChat(sessionKey);
  limit = 300_000;
  rejection =
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 190000 tokens.";

  await sendChatAndWait(chat.client, sessionKey, "What changed since the first report?", 90_000);

  expect(log).toEqual(["rejected", "failed summary", "answer"]);
}, 240_000);

it("answers from a shortened copy when automatic compaction is off", async () => {
  compactionEnabled = false;
  const sessionKey = "agent:main:rejected-prompt-compaction-off";
  await buildLongChat(sessionKey);
  limit = 60_000;

  await sendChatAndWait(chat.client, sessionKey, "What changed since the first report?", 90_000);

  expect(log).toEqual(["rejected", "failed summary", "answer"]);
}, 240_000);

it.each([
  { compaction: true, steps: 0 },
  { compaction: false, steps: 0 },
  { compaction: true, steps: 1 },
  { compaction: false, steps: 1 },
])(
  "sends the shortened copy again after a temporary provider error, $steps tool steps, compaction $compaction",
  async ({ compaction, steps }) => {
    compactionEnabled = compaction;
    const sessionKey = `agent:main:rejected-prompt-unavailable-${compaction}-${steps}`;
    await buildLongChat(sessionKey);
    limit = compaction ? limit : 60_000;
    toolSteps = steps;
    unavailableAfterAnswers = answered.length + steps;
    const before = log.length;

    await sendChatAndWait(chat.client, sessionKey, "Read the note, then sum up.", 90_000);

    expect(log.slice(before)).toEqual([
      "rejected",
      "failed summary",
      ...Array.from({ length: steps }, () => "answer"),
      "unavailable",
      "answer",
    ]);
    expect(answered.at(-1)).toContain("Read the note, then sum up.");
    expect(answered.at(-1)!.split("NOTE_END")).toHaveLength(steps + 1);
  },
  240_000,
);
