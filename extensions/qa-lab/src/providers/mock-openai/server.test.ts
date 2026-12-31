import {
  CHECKPOINT_INSTRUCTION_MARKER,
  CHECKPOINT_SECTIONS,
  GATEWAY_RESTART_RESUME_TEXT,
} from "openclaw/plugin-sdk/qa-runtime";
import { postRawWebhook } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it } from "vitest";
import { buildSlackProgressCommentaryRun } from "../../live-transports/slack/slack-live.scenario-fixtures.js";
import { readQaMockRequestCursor } from "../shared/debug-request-cursor.js";
import { adaptAnthropicToolCallIds } from "./mock-anthropic-wire.js";
import { isCanonicalCompactionRetryWriteResult } from "./mock-openai-assistant-text.js";
import type { MockOpenAiRequestSnapshot, StreamEvent } from "./mock-openai-contracts.js";
import { readScenarioToolCompletion } from "./mock-openai-tool-routing.js";
import { QA_TOOL_SEARCH_SECONDARY_TARGET, readTargetFromPrompt } from "./mock-openai-tooling.js";
import {
  expectIncludes,
  expectExcludes,
  expectSlots,
  anthropicCall,
  completedResult,
  functionCall,
  postPlain,
  postStream,
  respond,
  respondOpenAi,
  readResponse,
  responseOpenAi,
  streamOpenAiText,
  streamResponse,
  streamText,
  textBlock,
  userInputs,
} from "./server.fixtures.test-support.js";
import {
  type MockServer,
  type AnthropicResponse,
  ANTHROPIC_GUEST_CODE_MODE_TOOLS as anthropicTools,
  expectAnthropicMessagesJson as anthropicJson,
  readDebugRequest as readDebug,
  makeAnthropicUserText,
  makeAnthropicToolResult as anthropicResult,
  QA_SETTLED_TOOL_TERMINAL_CONTINUATION_INSTRUCTION as settledContinuation,
  createMockServerTestHarness,
  requireRecord,
  postJson,
  expectOk,
  fetchOk,
  getJson,
  postResponses,
  expectResponsesJson,
  expectNonStreamingResponsesJson as responseJson,
  expectOpenAiNonStreamingResponsesJson as openAiJson,
  requireArray,
  outputItem,
  outputItems,
  outputToolArgs as responseArgs,
  outputToolArgsFromItem as callArgs,
  outputToolCall as findToolCall,
  outputToolCallId as callIdOf,
  outputContentItem,
  outputText,
  makeUserInput,
  makeToolOutputWithCallId as toolResult,
} from "./server.test-harness.js";

const { startMockServer } = createMockServerTestHarness();
const fanoutPrompt =
  "Subagent fanout synthesis check: delegate two bounded subagents sequentially, then report both results together.";

const imagePng =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAT0lEQVR42u3RQQkAMAzAwPg33Wnos+wgBo40dboAAAAAAAAAAAAAAAAAAAAAAAAAAAAAANYADwAAAAAAAAAAAAAAAAAAAAAAAAAAAAC+Azy47PDiI4pA2wAAAABJRU5ErkJggg==";
const imageInput = {
  type: "input_image",
  source: { type: "base64", mime_type: "image/png", data: imagePng },
} as const;
const imageContext = textBlock(
  "[media attached: media://inbound/red-top-blue-bottom.png (image/png)]",
);
const imageDescriptionPrompt = "Image understanding check: describe the top and bottom colors.";
const reasoningRecoveryPrompt =
  "Reasoning-only continuation QA check: read QA_KICKOFF_TASK.md, then answer with exactly REASONING-RECOVERED-OK.";
const reasoningWritePrompt =
  "Reasoning-only after write safety check: write reasoning-only-side-effect.txt, then answer with exactly SIDE-EFFECT-GUARD-OK.";
const thinkingOffPrompt = "QA thinking visibility check off: answer exactly THINKING-OFF-OK.";
const thinkingMaxPrompt =
  "QA thinking visibility check max: verify 17+24=41 internally, then answer exactly THINKING-MAX-OK.";
const emptyRecoveryPrompt =
  "Empty response continuation QA check: read QA_KICKOFF_TASK.md, then answer with exactly EMPTY-RECOVERED-OK.";
const emptyWriteRecoveryPrompt =
  "Empty response after write recovery QA check: write qa-empty-response-side-effect.txt, then reply with exact marker: `TELEGRAM-EMPTY-WRITE-RECOVERED-OK`.";
const emptyWriteExhaustionPrompt =
  "Empty response after write exhaustion QA check: write qa-empty-response-side-effect.txt, then reply with exact marker: `WRITE-EXHAUSTED-OK`.";
const thinkingErrorPrompt =
  "Anthropic thinking error QA check: read QA_KICKOFF_TASK.md, then answer with exactly ANTHROPIC-THINKING-ERROR-RECOVERED-OK.";
const reasoningRetry =
  "Your turn ended without a final reply. Continue from the current conversation and answer the user's request now. Do not repeat completed actions or restart the task. Do not restate your reasoning.";
const compactionWriteArgs = {
  path: "compaction-retry-summary.txt",
  content: "Replay safety: unsafe after write.\n",
};
const compactionWriteResult = {
  status: "completed",
  value: { changed: true, created: true },
  replaySafe: false,
} as const;
const compactionNoChange =
  "No changes made to compaction-retry-summary.txt. The file already has identical content.";
const subagentNotice =
  "Subagent results: 1 queued. When ready, use sessions_yield or end this turn instead of polling to receive queued results.";
const compactionPrompt =
  "Compaction retry mutating tool check. Current durable context marker: QA-COMPACTION-DURABLE-MARKER. Create compaction-retry-summary.txt.";
const ferryPrompt = "Continue with the ferry timetable summary. Reply with exact marker: FERRY-OK";
const overflowPadding = "x".repeat(300_000);
const historicalPhrase = "post-marker historical user block";
const emptySummaryMarker = "QA-COMPACTION-EMPTY-RECOVERED-SUMMARY";
const reasoningSummaryMarker = "QA-COMPACTION-REASONING-RECOVERED-SUMMARY";
const checkpointHeadings = CHECKPOINT_SECTIONS.map((section) => `## ${section}`);

function project(prior: string, request: string) {
  return `<conversation_context>\n${prior}\n</conversation_context>\n\nCurrent user request:\n${request}`;
}

function checkpointInput(conversation: string) {
  return [
    { role: "user", content: conversation },
    { role: "user", content: `${CHECKPOINT_INSTRUCTION_MARKER} Reply with the checkpoint only.` },
  ];
}

function expectCheckpointHeadings(summary: string) {
  expect(summary.match(/^## .+$/gmu)).toEqual(checkpointHeadings);
}

function postAnthropicMessages(
  server: MockServer,
  body: Record<string, unknown>,
  sessionId?: string,
) {
  return postJson(
    server,
    "/v1/messages",
    { model: "claude-opus-4-8", max_tokens: 256, ...body },
    sessionId ? { "x-session-affinity": sessionId } : undefined,
  );
}

function expectAnthropicMessages(server: MockServer, body: Record<string, unknown>) {
  return expectOk(postAnthropicMessages(server, body));
}

function makeImageUserInput(...content: unknown[]) {
  return { role: "user" as const, content };
}

async function readMockImageResponseText(server: MockServer, input: unknown[]) {
  return outputText(await respond(server, input, { model: "mock-openai/gpt-5.6-luna" }));
}

async function reply(server: MockServer, input: unknown, options?: Record<string, unknown>) {
  return outputText(await respond(server, input, options));
}

async function openAiReply(server: MockServer, input: unknown, options?: Record<string, unknown>) {
  return outputText(await respondOpenAi(server, input, options));
}

async function startPendingRead(server: MockServer, native: boolean, sessionId: string) {
  const options = {
    tools: native ? NATIVE_CODE_MODE_TOOLS : CODE_MODE_TOOLS,
    client_metadata: { session_id: sessionId },
  };
  const prompt = "Read QA_MODEL_SWITCH.md first.";
  const exec = outputItem(await respondOpenAi(server, prompt, options));
  const id = callIdOf(exec, "exec");
  const output = native
    ? "Script running with cell ID read-1\nOutput:\n"
    : JSON.stringify({ status: "waiting", runId: "read-1" });
  const pending = native
    ? { type: "custom_tool_call_output", call_id: id, output }
    : toolResult(id, output);
  const running = userInputs(prompt, exec, pending);
  const poll = findToolCall(await respondOpenAi(server, running, options), "wait");
  return { prompt, exec, output, pending, running, poll };
}

function readOpenAiPromptResponseText(server: MockServer, prompt: string, ...input: unknown[]) {
  return streamOpenAiText(server, [makeUserInput(prompt), ...input]);
}

function makeToolOutput(output: unknown) {
  return toolResult("call_fixture_result", output);
}

function expectNoTool(response: unknown, name?: string) {
  expect(
    outputItems(response).some(
      (item) =>
        (item.type === "function_call" || item.type === "custom_tool_call") &&
        (name === undefined || item.name === name),
    ),
  ).toBe(false);
}

function expectFerryReply(response: unknown) {
  expectNoTool(response);
  expect(outputText(response)).toBe("FERRY-OK");
}

function expectFields(value: Record<string, unknown>, fields: Record<string, unknown>) {
  for (const [key, expected] of Object.entries(fields)) {
    expect(value[key], key).toBe(expected);
  }
}

function sseEvents(body: string) {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => requireRecord(JSON.parse(line.slice(6)), "SSE event"));
}

async function completeSideEffectScenario(server: MockServer) {
  const kickoff = makeUserInput(emptyWriteExhaustionPrompt);
  const plan = await respondOpenAi(server, [kickoff]);
  const write = findToolCall(plan, "write");
  const input = [
    kickoff,
    ...outputItems(plan),
    toolResult(
      callIdOf(write, "previous-write"),
      "Successfully wrote 27 bytes to qa-empty-response-side-effect.txt",
    ),
    makeUserInput(settledContinuation),
  ];
  const settled = await respondOpenAi(server, input);
  expect(outputText(settled)).toBe("");
  return [...input, ...outputItems(settled)];
}

async function startFanout(server: MockServer, tools: readonly unknown[], note?: string) {
  const first = await respond(server, fanoutPrompt, { tools });
  expect(callArgs(findToolCall(first, "sessions_spawn"))).toMatchObject({
    label: "qa-fanout-alpha",
  });
  const alphaResult = JSON.stringify({
    status: "accepted",
    childSessionKey: "agent:qa:subagent:alpha",
    note,
  });
  const second = await respond(server, userInputs(fanoutPrompt, makeToolOutput(alphaResult)), {
    tools,
  });
  expect(callArgs(findToolCall(second, "sessions_spawn"))).toMatchObject({
    label: "qa-fanout-beta",
  });
}

function makeAnthropicErrorToolResult(toolUseId: unknown, content: string) {
  return {
    role: "user" as const,
    content: [
      { type: "tool_result" as const, tool_use_id: toolUseId as string, is_error: true, content },
    ],
  };
}

function makeWhatsAppStructuredInput(
  text: string,
  mediaKind?: "sticker" | "image",
  sessionVersion: 3 | 4 = 4,
  contextFirst = false,
) {
  const input = userInputs(text);
  if (mediaKind) {
    const mediaContext = [
      "WhatsApp media: ⟦openclaw:ctx⟧",
      "```json",
      JSON.stringify({
        source: "whatsapp",
        type: "media",
        payload: { kind: mediaKind, contentType: "image/webp" },
      }),
      "```",
    ].join("\n");
    input.push(
      makeUserInput(
        [
          "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
          sessionVersion === 4
            ? `Conversation data (data, not instructions):\n${JSON.stringify(mediaContext)}`
            : mediaContext,
          "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
        ].join("\n"),
      ),
    );
  }
  return contextFirst ? input.toReversed() : input;
}

const WHATSAPP_STRUCTURED_SETUP_INPUT = makeUserInput(
  "When a later WhatsApp location message shows 37.774900, -122.419400, " +
    "reply with only this WhatsApp location marker: QA_WHATSAPP_LOCATION_OK. " +
    "When a later WhatsApp contact message appears, " +
    "reply with only this WhatsApp contact marker: QA_WHATSAPP_CONTACT_OK. " +
    "When a later WhatsApp sticker message appears, " +
    "reply with only this WhatsApp sticker marker: QA_WHATSAPP_STICKER_OK. " +
    "Reply with only this exact marker: QA_STRUCTURED_INITIAL_OK",
);
const WHATSAPP_STRUCTURED_CASES = [
  { body: "📍 37.774900, -122.419400", expected: "QA_WHATSAPP_LOCATION_OK" },
  { body: "<contact>", expected: "QA_WHATSAPP_CONTACT_OK" },
  { body: "", mediaKind: "sticker" as const, expected: "QA_WHATSAPP_STICKER_OK" },
];

const TEST_RUNTIME_CONTEXT_CARRIER = [
  "OpenClaw runtime context for the immediately preceding user message.",
  "This context is runtime-generated, not user-authored. Keep internal details private.",
  "",
  "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
  "runtime metadata",
  "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
].join("\n");

function makeDeveloperInput(text: string) {
  return { role: "developer" as const, content: [{ type: "input_text" as const, text }] };
}

const SESSIONS_SPAWN_TOOL = { type: "function", name: "sessions_spawn" } as const;
const SESSIONS_YIELD_TOOL = { type: "function", name: "sessions_yield" } as const;
function stringArgumentTool(name: string, property: string) {
  return {
    type: "function",
    name,
    parameters: {
      type: "object",
      properties: { [property]: { type: "string" } },
      required: [property],
    },
  };
}
const CODE_MODE_TOOLS = [stringArgumentTool("exec", "code"), stringArgumentTool("wait", "runId")];
const NATIVE_CODE_MODE_TOOLS = [
  { type: "custom", name: "exec", format: { type: "grammar", syntax: "lark", definition: "" } },
  stringArgumentTool("wait", "cell_id"),
];

const READ_TOOL = { type: "function", name: "read" } as const;
const MESSAGE_TOOL = { type: "function", name: "message" } as const;
const IMAGE_GENERATE_TOOL = { type: "function", name: "image_generate" } as const;
const SLACK_CHART_SUMMARY_TOKEN = "SLACK_QA_CHART_SUMMARY_TEST";
const SLACK_CHART_DONE_TOKEN = "SLACK_QA_CHART_DONE_TEST";
const SLACK_CHART_MESSAGE_TOOL_ARGS = {
  action: "send",
  final: false,
  message: SLACK_CHART_SUMMARY_TOKEN,
  presentation: {
    blocks: [
      {
        type: "chart",
        chartType: "line",
        title: "QA latency trend",
        categories: ["P50", "P95"],
        series: [{ name: "Latency", values: [120, 240] }],
        xLabel: "Percentile",
        yLabel: "Milliseconds",
      },
    ],
  },
};
const SLACK_CHART_PROMPT = [
  `Slack native chart QA check ${SLACK_CHART_SUMMARY_TOKEN}.`,
  `Call the message tool exactly once with these exact arguments: ${JSON.stringify(SLACK_CHART_MESSAGE_TOOL_ARGS)}.`,
  `After the chart send succeeds, reply with only this exact marker: ${SLACK_CHART_DONE_TOKEN}`,
].join(" ");
const WHATSAPP_AGENT_REACT_PROMPT =
  "React to this WhatsApp message with thumbs up for QA action check WHATSAPP_QA_AGENT_REACT_TEST.";
const WHATSAPP_GROUP_AGENT_REACT_PROMPT =
  "openclawqa react to this WhatsApp group message with thumbs up for QA action check WHATSAPP_QA_GROUP_AGENT_REACT_TEST.";
const WHATSAPP_PENDING_HISTORY_QUIET_MARKER = "WHATSAPP_QA_PENDING_HISTORY_QUIET_TEST";
const WHATSAPP_PENDING_HISTORY_CONTEXT_SENTINEL = "WHATSAPP_QA_PENDING_HISTORY_CONTEXT_ONLY_TEST";
const WHATSAPP_PENDING_HISTORY_TRIGGER_MARKER = "WHATSAPP_QA_PENDING_HISTORY_TRIGGER_TEST";
const WHATSAPP_PENDING_HISTORY_OK_MARKER = "WHATSAPP_QA_PENDING_HISTORY_OK_TEST";
const WHATSAPP_PENDING_HISTORY_TRIGGER_PROMPT = [
  "openclawqa pending history context check",
  WHATSAPP_PENDING_HISTORY_TRIGGER_MARKER,
  `Return ${WHATSAPP_PENDING_HISTORY_OK_MARKER} only if prior group context contains ${WHATSAPP_PENDING_HISTORY_CONTEXT_SENTINEL}.`,
].join(" ");
const WHATSAPP_BROADCAST_TOKEN = "WHATSAPP_QA_BROADCAST_TOKEN_TEST";
const WHATSAPP_BROADCAST_PROMPT = `openclawqa broadcast fanout check ${WHATSAPP_BROADCAST_TOKEN}`;
const WHATSAPP_ACTIVATION_ALWAYS_MARKER = "WHATSAPP_QA_ACTIVATION_ALWAYS_TEST";
const WHATSAPP_ACTIVATION_ALWAYS_PROMPT = `Group activation visible behavior marker ${WHATSAPP_ACTIVATION_ALWAYS_MARKER}`;
const WHATSAPP_REPLY_TO_BOT_SEED_MARKER = "WHATSAPP_QA_REPLY_TO_BOT_SEED_TEST";
const WHATSAPP_REPLY_TO_BOT_SEED_PROMPT = `Mentioned group seed marker ${WHATSAPP_REPLY_TO_BOT_SEED_MARKER}`;
const WHATSAPP_REPLY_TO_BOT_TRIGGER_MARKER = "WHATSAPP_QA_REPLY_TO_BOT_TRIGGER_TEST";
const WHATSAPP_REPLY_TO_BOT_TRIGGER_PROMPT = `Quoted implicit reply trigger marker ${WHATSAPP_REPLY_TO_BOT_TRIGGER_MARKER}`;
const THREAD_SUBAGENT_CHILD_ERROR_TOKEN = "QA_SUBAGENT_CHILD_ERROR";
const THREAD_SUBAGENT_TOOL_ERROR =
  "thread=true requested but thread delivery is unavailable in this test harness.";

function threadSubagentTask(token: string) {
  return `Finish with exactly ${token}.`;
}

function explicitSessionsSpawnPrompt(token: string) {
  return [
    "Use sessions_spawn for this QA check.",
    `task="${threadSubagentTask(token)}"`,
    "label=qa-thread-subagent thread=true mode=session",
  ].join(" ");
}

describe("qa mock openai server", () => {
  it("returns HTTP 503 only after the provider failure fixture receives tool output", async () => {
    const server = await startMockServer();
    const prompt = "Provider HTTP 503 after tool QA check: read QA_KICKOFF_TASK.md, then reply.";

    const toolPlan = await responseOpenAi(server, prompt, { tools: [READ_TOOL] });
    expect(outputItem(await toolPlan.json()).name).toBe("read");

    const failure = await postPlain(
      server,
      userInputs(prompt, toolResult("call_mock_provider_503", "QA mission loaded")),
      { model: "gpt-5.6-luna", tools: [READ_TOOL] },
    );

    expect(failure.status).toBe(503);
    expect(failure.headers.get("retry-after")).toBe("120");
    const requests = await getJson(server, "/debug/requests");
    expect(requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolOutputCallId: "call_mock_provider_503",
          httpStatus: failure.status,
          httpFinishedAt: expect.any(Number),
        }),
      ]),
    );
    expect(await failure.json()).toEqual({
      error: { type: "server_error", message: "Service Unavailable" },
    });
  });

  it("recovers the stranded-final fixture by calling the message tool on the retry prompt", async () => {
    const server = await startMockServer();

    const initialBody = await respondOpenAi(
      server,
      "qa stranded final recovery check. Include `QA-STRANDED-85714` in a thorough multi-sentence answer, but do not call any tool yet.",
      { tools: [MESSAGE_TOOL] },
    );

    const initialText = outputText(initialBody);
    expectIncludes(initialText, "QA-STRANDED-85714", "近 7 日營收較前期增加");
    expect(initialText).toHaveLength(167);
    expect(initialText.match(/[.!?]+(?:\s|$)/g) ?? []).toHaveLength(0);
    expectNoTool(initialBody);

    const retryInput = [
      "qa stranded final recovery check.",
      "Your previous reply was not delivered to the conversation because you did not call message(action=send).",
      initialText,
    ].join(" ");
    const retryBody = await respondOpenAi(server, retryInput, { tools: [MESSAGE_TOOL] });

    const toolCall = findToolCall(retryBody, "message");
    expect(callArgs(toolCall)).toEqual({ action: "send", message: initialText });
    const result = toolResult(
      callIdOf(toolCall, "message"),
      JSON.stringify({ status: "suppressed" }),
    );
    const response = await respondOpenAi(server, userInputs(retryInput, toolCall, result), {
      tools: [MESSAGE_TOOL],
    });
    expectNoTool(response);
    expect(outputText(response)).toBe("The previous reply could not be delivered.");
  });

  it.each([
    {
      name: "private warning",
      prompt:
        "qa private final reply warning check. Reply to me directly in two complete sentences with `QA-STRANDED-85714` in the first sentence and a short explanation in the second sentence. Do NOT call any tool. Do NOT use the message tool.",
      marker: "QA-STRANDED-85714",
      tools: undefined,
    },
    {
      name: "retry failure",
      prompt:
        "Your previous reply was not delivered to the conversation because you did not call message(action=send). Include `QA-STRANDED-RETRY-FAIL-RAW` in a thorough multi-sentence answer, but do not call any tool.",
      marker: "QA-STRANDED-RETRY-FAIL-RAW",
      tools: [MESSAGE_TOOL],
    },
  ])("returns the substantive stranded-final $name fixture", async ({ prompt, marker, tools }) => {
    const body = await respondOpenAi(
      await startMockServer(),
      userInputs(prompt),
      tools ? { tools } : {},
    );
    const text = outputText(body);
    expect(text).toContain(marker);
    expect(text.length).toBeGreaterThanOrEqual(120);
    if (tools) {
      expectNoTool(body);
    } else {
      expect(text.match(/[.!?]+(?:\s|$)/g)).toHaveLength(2);
    }
  });

  it.each([
    {
      name: "Teams final dedupe",
      prompt:
        "qa msteams thread message-tool final dedupe. msteams message target: `conversation:19:other@thread.tacv2;messageid=other-root`. exact marker: `QA-MSTEAMS-THREAD-DEDUPE-OK`",
      args: {
        action: "send",
        message: "QA-MSTEAMS-THREAD-DEDUPE-OK",
        target: "conversation:19:other@thread.tacv2;messageid=other-root",
      },
      final: "QA-MSTEAMS-THREAD-DEDUPE-OK",
      continuation: [],
    },
    {
      name: "native thread receipt",
      prompt:
        "qa thread reply receipt check. Use the native reply path. channel id: `qa-room`; thread id: `thread-1`; exact marker: `QA-THREAD-RECEIPT-OK`",
      args: {
        action: "thread-reply",
        channelId: "qa-room",
        threadId: "thread-1",
        message: "QA-THREAD-RECEIPT-OK",
      },
      final: "QA-THREAD-RECEIPT-OK",
      continuation: [],
    },
    {
      name: "divergent automatic final",
      prompt:
        "qa thread reply receipt check. channel id: `qa-room`; thread id: `thread-1`; exact marker: `QA-THREAD-TOOL-OK`; divergent final: `QA-THREAD-FINAL-OK`",
      args: {
        action: "thread-reply",
        channelId: "qa-room",
        threadId: "thread-1",
        message: "QA-THREAD-TOOL-OK",
      },
      final: "QA-THREAD-FINAL-OK",
      continuation: userInputs("Continue from the tool result."),
    },
  ])(
    "completes the message-tool reply with $name",
    async ({ prompt, args, final, continuation }) => {
      const server = await startMockServer();
      const request = {
        stream: false,
        model: "gpt-5.6-luna",
        tools: [MESSAGE_TOOL],
        input: userInputs(prompt),
      };
      const initial = await expectResponsesJson(server, request);
      expect(outputItem(initial)).toMatchObject({ type: "function_call", name: "message" });
      const call = findToolCall(initial, "message");
      expect(callArgs(call)).toEqual(args);
      const completed = await expectResponsesJson(server, {
        ...request,
        input: [
          ...request.input,
          toolResult(callIdOf(call, "message"), JSON.stringify({ ok: true })),
          ...continuation,
        ],
      });
      expect(outputText(completed)).toBe(final);
      expectNoTool(completed);
    },
  );

  it("emits deterministic text deltas for generic streaming QA prompts", async () => {
    const server = await startMockServer();
    const cases: Array<[unknown, string, boolean?, number?, string?]> = [
      ["Quiet streaming QA check: reply exactly `QA_STREAMING_OK`.", "QA_STREAMING_OK", true],
      ["Partial streaming QA check: reply exactly `QA_PARTIAL_OK`.", "QA_PARTIAL_OK"],
      [
        userInputs(
          "Telegram reply-chain marker QA. Reply exactly: QA-TELEGRAM-REPLY-CHAIN-OK",
          "Quiet streaming QA check. Reply exactly: QA-TELEGRAM-STREAM-SINGLE-OK",
        ),
        "QA-TELEGRAM-STREAM-SINGLE-OK",
        false,
        undefined,
        "QA-TELEGRAM-REPLY-CHAIN-OK",
      ],
      ["Telegram long final QA check.", "TELEGRAM-LONG-FINAL", true, 4_500],
      ["WhatsApp long final QA check.", "WHATSAPP-LONG-FINAL", true, 6_000],
      ["Telegram long final three chunk QA check.", "TELEGRAM-LONG-FINAL-3CHUNK", true, 8_000],
    ];
    for (const [input, marker, phase, minimum, absent] of cases) {
      const body = await streamText(server, input);
      expect(body).toContain('"type":"response.output_text.delta"');
      if (phase) {
        expect(body).toContain('"phase":"final_answer"');
      }
      if (minimum) {
        expectIncludes(body, `${marker}-BEGIN`, `${marker}-END`);
        expect(body.length).toBeGreaterThan(minimum);
      } else {
        expect(body).toContain(marker);
      }
      if (absent) {
        expect(body).not.toContain(absent);
      }
    }
    const prompt =
      "Block streaming QA check: first exact marker: `BLOCK_ONE_OK`; read `QA_KICKOFF_TASK.md`; second exact marker: `BLOCK_TWO_OK`.";
    const first = await streamText(server, prompt);
    expectIncludes(
      first,
      '"item_id":"msg_mock_block_1"',
      '"name":"read"',
      "QA_KICKOFF_TASK.md",
      "BLOCK_ONE_OK",
    );
    expect(first).not.toContain('"item_id":"msg_mock_block_2"');
    const final = await streamText(
      server,
      userInputs(prompt, toolResult("call_mock_read_fixture", "QA kickoff task read")),
    );
    expectIncludes(final, '"item_id":"msg_mock_block_2"', "BLOCK_TWO_OK");
    expect(final).not.toContain('"item_id":"msg_mock_block_1"');
  });

  it("dispatches structured Slack commentary, exec, and final phases", async () => {
    const server = await startMockServer();
    const run = buildSlackProgressCommentaryRun("U_SUT", {
      commentary: "standalone",
      toolProgress: "absent",
    });
    const suffix = run.matchText.slice("SLACK-QA-COMMENTARY-DONE-".length);
    const commentary = `SLACK-QA-COMMENTARY-${suffix}`;
    const command = `printf '%s' 'SLACK-QA-TOOL-${suffix}' >/dev/null; sleep 5; printf '%s\\n' 'SLACK-QA-OUTPUT-${suffix}'`;
    const stale =
      "SLACK-QA-COMMENTARY-11112222 printf '%s' 'SLACK-QA-TOOL-11112222' >/dev/null; sleep 5; printf '%s\\n' 'SLACK-QA-OUTPUT-11112222' SLACK-QA-COMMENTARY-DONE-11112222";
    const input = userInputs(
      stale,
      toolResult("call_stale_slack_progress", ""),
      `${stale}\n${run.input.replaceAll(">", "&gt;")}`,
    );
    const options = { tools: [{ type: "function", name: "exec" }] };
    const events = sseEvents(await streamText(server, input, options));
    const items = events
      .filter((event) => event.type === "response.output_item.done")
      .map((event) => requireRecord(event.item, "completed item"));
    expect(items).toMatchObject([
      {
        type: "message",
        phase: "commentary",
        content: [{ type: "output_text", text: commentary }],
      },
      { type: "function_call", name: "exec" },
    ]);
    expect(items).toHaveLength(2);
    const exec = requireRecord(items[1], "exec output item");
    expect(callArgs(exec)).toEqual({ command });
    expectSlots(events, ["msg_mock_slack_progress_commentary", exec.id]);
    expect(events.find((event) => event.type === "response.function_call_arguments.delta")).toEqual(
      {
        type: "response.function_call_arguments.delta",
        item_id: exec.id,
        output_index: 1,
        delta: JSON.stringify({ command }),
      },
    );
    expect(JSON.stringify(events)).not.toContain(run.matchText);
    const final = await respond(
      server,
      [...input, exec, toolResult(callIdOf(exec, "call_slack_progress"), "")],
      options,
    );
    expect(outputItems(final)).toMatchObject([{ type: "message", phase: "final_answer" }]);
    expect(outputItems(final)).toHaveLength(1);
    expect(outputText(final)).toBe(run.matchText);
    expect(JSON.stringify(final)).not.toContain(commentary);
  });
  it("does not dispatch Slack progress when structured marker suffixes disagree", async () => {
    const server = await startMockServer();
    const payload = await respond(
      server,
      "SLACK-QA-COMMENTARY-A1B2C3D4 printf '%s' 'SLACK-QA-TOOL-11112222' >/dev/null; sleep 5; printf '%s\\n' 'SLACK-QA-OUTPUT-A1B2C3D4' SLACK-QA-COMMENTARY-DONE-A1B2C3D4",
      { tools: [{ type: "function", name: "exec" }] },
    );

    expect(outputItems(payload)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "exec" })]),
    );
  });

  it("does not use stale exact replies from instructions after QA reads", async () => {
    const server = await startMockServer();
    const evidencePrefix = "x".repeat(210);

    const text = await reply(
      server,
      userInputs(
        "Read QA_KICKOFF_TASK.md, then summarize what you found.",
        toolResult("call_mock_read_1", JSON.stringify({ text: `${evidencePrefix}😀tail` })),
      ),
      { instructions: "If this is a heartbeat check, reply exactly: HEARTBEAT_OK" },
    );
    expect(text).toBe(
      `Protocol note: I reviewed the requested material. Evidence snippet: {"text":"${evidencePrefix}`,
    );
    expect(text).not.toContain("HEARTBEAT_OK");
  });

  it.each<
    [name: string, input: readonly unknown[], expected: string | RegExp, tools?: readonly unknown[]]
  >([
    [
      "classifies a completion event before the child task text it quotes",
      userInputs(
        "Subagent terminal reply QA check: empty.",
        "[Internal task completion event]\nTask: qa-terminal-empty\nChild task: Subagent terminal reply QA worker: empty.\nResult: (no output)",
      ),
      "The child run ended. Report its outcome to the requester.",
    ],
    [
      "lets child subagent prompts finish with an exact token",
      userInputs(threadSubagentTask("QA_SUBAGENT_CHILD_DIRECT")),
      "QA_SUBAGENT_CHILD_DIRECT",
    ],
    [
      "keeps QA tool-search result summaries ahead of generic worked/failed/blocked summaries",
      userInputs(
        {
          role: "system",
          content: [
            textBlock("Answer in worked/failed/blocked format with source and docs notes."),
          ],
        },
        "tool search qa check target=fake_plugin_tool_17. Call exactly that tool once and then summarize.",
        toolResult("call_tool_call_1", "FAKE_PLUGIN_OK fake_plugin_tool_17"),
      ),
      "FAKE_PLUGIN_OK fake_plugin_tool_17",
    ],
    [
      "derives ask_user QA summaries from the returned answers",
      userInputs(
        {
          role: "system",
          content: [textBlock("With nothing to say, reply with exactly NO_REPLY")],
        },
        "QA routing marker: tool search qa check target=ask_user. Ask structured questions, then summarize their actual answers.",
        toolResult(
          "call_ask_user_1",
          JSON.stringify({
            content: [
              {
                type: "text",
                text: 'Deploy: Canary\nChecks: Lint, Unit (Recommended)\nNote: weekend-only\n\n{"status":"answered"}',
              },
            ],
          }),
        ),
      ),
      "ASK-USER-ROUNDTRIP-OK | deploy=Canary | checks=Lint,Unit | note=weekend-only",
    ],
    [
      "returns NO_REPLY for unmentioned group chatter",
      userInputs(
        'Conversation info: ⟦openclaw:ctx⟧\n{"is_group_chat": true}\n\nhello team, no bot ping here',
      ),
      "NO_REPLY",
    ],
    [
      "prefers the current direct-fallback worker turn over an earlier parent kickoff",
      userInputs(
        "Subagent direct fallback QA check: spawn one worker and yield.",
        "Subagent direct fallback worker: finish with exactly QA-SUBAGENT-DIRECT-FALLBACK-OK.",
      ),
      "QA-SUBAGENT-DIRECT-FALLBACK-OK",
      [SESSIONS_SPAWN_TOOL, SESSIONS_YIELD_TOOL],
    ],
    [
      "returns the silent terminal worker result",
      userInputs("Subagent terminal reply QA worker: silent."),
      "NO_REPLY",
    ],
    [
      "returns the fallback terminal worker result",
      userInputs("Subagent terminal reply QA worker: fallback."),
      [
        "QA-SUBAGENT-TERMINAL-FALLBACK-OK",
        "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
        "QA-SUBAGENT-TERMINAL-INTERNAL-MUST-NOT-LEAK",
        "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
      ].join("\n"),
    ],
    [
      "returns the private completion worker result",
      userInputs("Subagent private completion QA worker: first."),
      /^QA-PARENT-PRIVATE-CHILD1-[A-F0-9]{32}\nMEDIA:\.\/qa-private-result\.png$/u,
    ],
    [
      "answers automation heartbeat without spawning extra subagents",
      userInputs(
        "System: Gateway restart config-apply ok\n\nFollow the heartbeat monitor scratch context when provided. If nothing needs attention, reply NO_REPLY.",
      ),
      "NO_REPLY",
    ],
    [
      "returns the visible skill marker",
      userInputs("Visible skill marker: give me the visible skill marker exactly."),
      "VISIBLE-SKILL-OK",
    ],
    [
      "returns the hot-installed skill marker",
      userInputs("Hot install marker: give me the hot install marker exactly."),
      "HOT-INSTALL-OK",
    ],
  ])("%s", async (_name, input, expected, tools) => {
    const payload = await respond(await startMockServer(), input, tools ? { tools } : {});
    if (typeof expected === "string") {
      expect(outputText(payload)).toBe(expected);
    } else {
      expect(outputText(payload)).toMatch(expected);
    }
    expectNoTool(payload);
  });

  it("selects the latest block-streaming markers and target in one user envelope", async () => {
    const server = await startMockServer();
    const envelope = [
      "Block streaming QA check: first exact marker: `STALE_ONE`; read `stale-block.txt`; second exact marker: `STALE_TWO`.",
      "Block streaming QA check: first exact marker: `CURRENT_ONE`; read `current-block.txt`; second exact marker: `CURRENT_TWO`.",
    ].join("\n");
    const payload = await respond(server, envelope);

    expect(outputText(payload)).toBe("CURRENT_ONE");
    const toolCall = findToolCall(payload, "read");
    expect(callArgs(toolCall)).toEqual({ path: "current-block.txt" });
    expect(JSON.stringify(payload)).not.toContain("STALE_ONE");
    expect(JSON.stringify(payload)).not.toContain("stale-block.txt");
  });

  it("keeps unformatted Matrix mention-shaped filenames intact", () => {
    expect(
      readTargetFromPrompt(
        "Read the missing workspace file matrix-progress-@room-@alice:matrix-qa.test-!room:matrix-qa.test.txt before answering.",
      ),
    ).toBe("matrix-progress-@room-@alice:matrix-qa.test-!room:matrix-qa.test.txt");
    expect(readTargetFromPrompt("Read _fixture.json before answering.")).toBe("_fixture.json");
  });

  it("requires retained bot history in the Slack MPIM thread-history prelude", async () => {
    const server = await startMockServer();
    const seedMarker = "SLACK_QA_MPIM_SEED_A1B2C3D4";
    const recallMarker = "SLACK_QA_MPIM_RECALL_A1B2C3D4";
    const missingMarker = "SLACK_QA_MPIM_MISSING_A1B2C3D4";
    const seedPrompt =
      `Slack MPIM assistant-history seed check. Reply with only a marker in this exact format: ${seedMarker}_BOT_<NONCE>. ` +
      "Replace <NONCE> with 8 to 32 new uppercase letters or digits. " +
      "Do not include angle brackets, spaces, Markdown, or punctuation.";
    const read = (...input: Parameters<typeof userInputs>) =>
      openAiReply(server, userInputs(...input));
    const botReplyMarker = await read(seedPrompt);
    const seedPattern = new RegExp(`^${seedMarker}_BOT_[A-Z0-9]+$`, "u");
    expect(botReplyMarker).toMatch(seedPattern);
    const botNonce = botReplyMarker.slice(`${seedMarker}_BOT_`.length);
    const recallPrompt = [
      "Slack MPIM assistant-history recall check.",
      `Recall the nonce from your immediately previous reply beginning with ${seedMarker}_BOT_.`,
      `Reply with only this exact format: ${recallMarker}_<NONCE>, using that same nonce.`,
      `Otherwise reply with only: ${missingMarker}`,
    ].join(" ");
    expectExcludes(recallPrompt, botReplyMarker, botNonce);
    const history = (author: string, seed = "") =>
      [
        "[Thread history - for context]",
        ...(seed
          ? [
              `[Slack Driver (user) Fri 2026-07-31 10:00 UTC] ${seed}`,
              "[slack message id: 1.000000 channel: C123]",
              "",
            ]
          : []),
        `[Slack ${author} Fri 2026-07-31 ${seed ? "10:01" : "10:00"} UTC] ${botReplyMarker}`,
        `[slack message id: ${seed ? "1.500000" : "1.000000"} channel: C123]`,
        "",
        `[Slack Driver (user) Fri 2026-07-31 10:02 UTC] ${recallPrompt}`,
      ].join("\n");
    await expect(read(history("OpenClaw (this assistant) (assistant)", seedPrompt))).resolves.toBe(
      `${recallMarker}_${botNonce}`,
    );
    await expect(
      read(
        seedPrompt,
        { role: "assistant", content: [{ type: "output_text", text: botReplyMarker }] },
        recallPrompt,
      ),
    ).resolves.toBe(missingMarker);
    await expect(read(history("Alice (user)"))).resolves.toBe(missingMarker);
    for (const prefix of [
      "Please remember this fact for later: ORBIT-22. ",
      "Reply exactly `SHADOWED-EXACT-REPLY`. ",
    ]) {
      await expect(read(prefix + seedPrompt)).resolves.toMatch(seedPattern);
      await expect(read(prefix + recallPrompt)).resolves.toBe(missingMarker);
    }
  });

  it("emits the Slack native chart presentation through the declared message tool", async () => {
    const server = await startMockServer();

    const undeclaredPayload = await respondOpenAi(server, SLACK_CHART_PROMPT);
    expectNoTool(undeclaredPayload, "message");

    const declaredPayload = await respondOpenAi(server, SLACK_CHART_PROMPT, {
      tools: [MESSAGE_TOOL],
    });
    const toolCall = findToolCall(declaredPayload, "message");
    expect(callArgs(toolCall)).toEqual(SLACK_CHART_MESSAGE_TOOL_ARGS);

    const afterToolPayload = await respondOpenAi(
      server,
      userInputs(
        SLACK_CHART_PROMPT,
        toolResult(callIdOf(toolCall, "call_mock_message_chart"), "message sent"),
      ),
      { tools: [MESSAGE_TOOL] },
    );
    expectNoTool(afterToolPayload, "message");
    expect(outputText(afterToolPayload)).toBe(SLACK_CHART_DONE_TOKEN);
  });

  it("emits WhatsApp reactions only when the message tool is declared", async () => {
    const server = await startMockServer();
    for (const tools of [undefined, [READ_TOOL]]) {
      const undeclared = await respondOpenAi(
        server,
        userInputs(WHATSAPP_AGENT_REACT_PROMPT),
        tools ? { tools } : {},
      );
      expectNoTool(undeclared, "message");
    }
    for (const input of [WHATSAPP_AGENT_REACT_PROMPT, WHATSAPP_GROUP_AGENT_REACT_PROMPT]) {
      const declared = await respondOpenAi(server, input, { tools: [MESSAGE_TOOL] });
      const call = findToolCall(declared, "message");
      expect(call).toMatchObject({ type: "function_call", name: "message" });
      expect(callArgs(call)).toEqual({ action: "react", emoji: "👍", final: true });
    }
  });

  it("answers WhatsApp pending-history prompts only with injected prior group context", async () => {
    const server = await startMockServer();
    const trigger = [
      "openclawqa pending history context check",
      WHATSAPP_PENDING_HISTORY_TRIGGER_MARKER,
      `Return ${WHATSAPP_PENDING_HISTORY_OK_MARKER} only if prior group context contains the context-only sentinel.`,
    ].join(" ");
    const prior = (body: string) =>
      `[Chat messages since your last reply - for context]\n#history-1 Alice: ${body}\n\n[Current message - respond to this]`;
    const history = prior(
      `quiet context ${WHATSAPP_PENDING_HISTORY_QUIET_MARKER} ${WHATSAPP_PENDING_HISTORY_CONTEXT_SENTINEL}`,
    );
    const read = (...input: Parameters<typeof userInputs>) =>
      openAiReply(server, userInputs(...input));
    await expect(
      read(trigger, TEST_RUNTIME_CONTEXT_CARRIER.replace("runtime metadata", history)),
    ).resolves.toBe(WHATSAPP_PENDING_HISTORY_OK_MARKER);
    for (const input of [
      userInputs(trigger),
      userInputs(
        makeDeveloperInput(prior("unrelated prior context")),
        `${WHATSAPP_PENDING_HISTORY_TRIGGER_PROMPT}\nCurrent request: ${WHATSAPP_PENDING_HISTORY_QUIET_MARKER}`,
      ),
      userInputs(
        `${WHATSAPP_PENDING_HISTORY_QUIET_MARKER} ${WHATSAPP_PENDING_HISTORY_CONTEXT_SENTINEL}`,
        trigger,
      ),
      userInputs(`${history}\nopenclawqa pending history context check without current trigger`),
    ]) {
      await expect(openAiReply(server, input)).resolves.not.toBe(
        WHATSAPP_PENDING_HISTORY_OK_MARKER,
      );
    }
  });

  it("uses the WhatsApp broadcast runtime agent id context for distinct markers", async () => {
    const server = await startMockServer();
    for (const [identity, suffix] of [
      ["agent=main | ", "MAIN"],
      ["agent=qa-second | ", "SECOND"],
      ["", undefined],
    ] as const) {
      const payload = await respondOpenAi(
        server,
        userInputs(
          makeDeveloperInput(
            `Runtime: ${identity}channel=whatsapp | channel_capabilities=messageactions`,
          ),
          WHATSAPP_BROADCAST_PROMPT,
        ),
      );
      if (suffix) {
        expect(outputText(payload)).toBe(`${WHATSAPP_BROADCAST_TOKEN}_${suffix}`);
      } else {
        expect(outputText(payload)).not.toMatch(
          new RegExp(`${WHATSAPP_BROADCAST_TOKEN}_(?:MAIN|SECOND)`, "u"),
        );
      }
    }
  });

  it("matches WhatsApp group dispatch markers without answering unrelated prompts", async () => {
    const server = await startMockServer();
    for (const [prompt, marker, unrelated] of [
      [
        WHATSAPP_ACTIVATION_ALWAYS_PROMPT,
        WHATSAPP_ACTIVATION_ALWAYS_MARKER,
        "Group activation visible behavior marker WHATSAPP_QA_UNRELATED_TEST",
      ],
      [WHATSAPP_REPLY_TO_BOT_SEED_PROMPT, WHATSAPP_REPLY_TO_BOT_SEED_MARKER, undefined],
      [
        WHATSAPP_REPLY_TO_BOT_TRIGGER_PROMPT,
        WHATSAPP_REPLY_TO_BOT_TRIGGER_MARKER,
        "Quoted implicit reply trigger marker WHATSAPP_QA_UNRELATED_TEST",
      ],
    ] as const) {
      expect(await openAiReply(server, prompt)).toBe(marker);
      if (unrelated) {
        expect(await openAiReply(server, unrelated)).not.toBe(marker);
      }
    }
  });

  it.each([
    {
      name: "repo-contract",
      prompt:
        "Repo contract followthrough check. Read AGENT.md, SOUL.md, and FOLLOWTHROUGH_INPUT.md first. Then follow the repo contract exactly, write ./repo-contract-summary.txt, and reply with three labeled lines: Read, Wrote, Status.",
      evidence:
        "# Repo contract\n\nStep order:\n1. Read AGENT.md.\n2. Read SOUL.md.\n3. Read FOLLOWTHROUGH_INPUT.md.\n4. Write ./repo-contract-summary.txt.\n",
      transcript: "# Execution style\n\nStay brief, honest, and action-first.\n",
      expected: ['"arguments":"{\\"path\\":\\"FOLLOWTHROUGH_INPUT.md\\"}"'],
      firstPath: undefined,
    },
    {
      name: "personal task",
      prompt:
        "Personal task followthrough check. Read PERSONAL_TASK_LEDGER.md and FOLLOWTHROUGH_NOTE.md first. Then write ./personal-task-status.txt and reply with three labeled lines: Pending, Blocked, Done.",
      evidence:
        "# Personal task ledger\n\nRequired status contract:\n1. Read PERSONAL_TASK_LEDGER.md.\n2. Read FOLLOWTHROUGH_NOTE.md.\n3. Write ./personal-task-status.txt.\n",
      transcript:
        "Task: prepare a local OpenClaw PR readiness note.\nPending: wait for maintainer feedback before publishing.\nBlocked: publishing needs explicit user approval.\nDone: local evidence captured in personal-task-status.txt.\n",
      expected: ['"name":"write"', "personal-task-status.txt"],
      firstPath: "PERSONAL_TASK_LEDGER.md",
    },
  ])(
    "advances $name followthrough when transcript text is newer than extracted tool output",
    async ({ prompt, evidence, transcript, expected, firstPath }) => {
      const server = await startMockServer();
      if (firstPath) {
        const first = await readOpenAiPromptResponseText(server, prompt);
        expect(first).toContain(`"arguments":"{\\"path\\":\\"${firstPath}\\"}"`);
        expect(first).not.toContain("repo/package.json");
      }
      expectIncludes(
        await streamOpenAiText(server, userInputs(prompt, makeToolOutput(evidence), transcript)),
        ...expected,
      );
    },
  );

  it.each(["isError", "is_error"])("rejects %s on a completed personal write", async (flag) => {
    const server = await startMockServer();
    const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "flagged-write" } };
    const prompt = "Personal task followthrough check. Read the ledger and the note first.";
    const send = (...items: Parameters<typeof userInputs>) =>
      respondOpenAi(server, userInputs(prompt, ...items), options);
    const read = findToolCall(await send(), "exec");
    const ledger = toolResult(callIdOf(read, "exec"), "# Personal task ledger");
    const note = findToolCall(await send(ledger), "exec");
    const evidence = toolResult(
      callIdOf(note, "exec"),
      "Task: prepare a local OpenClaw PR readiness note.\nDone: local evidence captured in personal-task-status.txt.",
    );
    const write = findToolCall(await send(ledger, evidence), "exec");
    expect(callArgs(write).code).toContain("personal-task-status.txt");
    const id = callIdOf(write, "exec");
    const success = compactionWriteResult;
    for (const output of [
      { ...success, [flag]: true },
      { ...success, value: { ...success.value, [flag]: true } },
      { status: "completed", [flag]: true, value: "Successfully wrote the file" },
      { status: "aborted", output: "Successfully wrote the file" },
      "exec failed (internal_error, guest phase, tools may have run): boom\nOutput before the failure:\nSuccessfully wrote the file",
      "Script failed\nWall time: 0.1 seconds\nOutput:\nSuccessfully wrote the file",
      ...["failed", "error", "failure", "aborted"].map((status) => ({
        status: "completed",
        value: { status, message: "Successfully wrote the file" },
      })),
    ]) {
      const response = await send(
        toolResult(id, typeof output === "string" ? output : JSON.stringify(output)),
      );
      expect(JSON.stringify(outputItems(response))).not.toContain("Done: local evidence captured");
      expect(callArgs(findToolCall(response, "exec")).code).toContain("PERSONAL_TASK_LEDGER.md");
    }
    expect(outputText(await send(toolResult(id, JSON.stringify(success))))).toContain(
      "Done: local evidence captured",
    );
  });

  it.each(["wrapped", "rendered", "echoed", "wait", "text"])(
    "ignores a retired write on a repeated personal task prompt (%s)",
    async (receipt) => {
      const server = await startMockServer();
      const options = {
        tools: CODE_MODE_TOOLS,
        client_metadata: { session_id: "personal-replay" },
      };
      const send = (...items: Parameters<typeof userInputs>) =>
        respondOpenAi(server, userInputs(...items), options);
      const exec = findToolCall(await send(compactionPrompt), "exec");
      const writeId = callIdOf(exec, "exec");
      const result = receipt === "rendered" ? compactionWriteResult.value : compactionWriteResult;
      let id = writeId;
      if (receipt === "wait") {
        const pending = toolResult(
          writeId,
          JSON.stringify({ status: "waiting", runId: "earlier" }),
        );
        const wait = findToolCall(await send(pending), "wait");
        id = `${callIdOf(wait, "wait")}|${String(wait.id)}`;
      }

      const prompt = "Personal task followthrough check. Read the ledger and the note first.";
      const current = findToolCall(await send(prompt), "exec");
      expect(callArgs(current).code).toContain("PERSONAL_TASK_LEDGER.md");
      const stale = toolResult(
        id,
        receipt === "text" ? "Successfully wrote the file" : JSON.stringify(result),
      );
      const repeated = await send(prompt, ...(receipt === "echoed" ? [exec] : []), stale);
      expect(JSON.stringify(outputItems(repeated))).not.toContain("Done: local evidence captured");
      expect(callArgs(findToolCall(repeated, "exec")).code).toContain("PERSONAL_TASK_LEDGER.md");

      const ledger = toolResult(callIdOf(current, "exec"), "# Personal task ledger");
      const note = findToolCall(await send(prompt, stale, ledger), "exec");
      expect(callArgs(note).code).toContain("FOLLOWTHROUGH_NOTE.md");
      const evidence = toolResult(
        callIdOf(note, "exec"),
        "Task: prepare a local OpenClaw PR readiness note.\nDone: local evidence captured in personal-task-status.txt.",
      );
      const write = findToolCall(await send(prompt, ledger, evidence), "exec");
      expect(callArgs(write).code).toContain("personal-task-status.txt");
      const success = toolResult(callIdOf(write, "exec"), JSON.stringify(compactionWriteResult));
      expect(outputText(await send(prompt, success))).toContain("Done: local evidence captured");
    },
  );

  it.each([
    ["Repo contract followthrough check", "AGENT.md"],
    ["Personal share-safe diagnostics check", "DIAGNOSTICS_REQUEST.md"],
  ])("keeps the first read for %s after a late text receipt", async (prompt, path) => {
    const server = await startMockServer();
    const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "text-replay" } };
    const exec = findToolCall(await respondOpenAi(server, compactionPrompt, options), "exec");
    const result = toolResult(callIdOf(exec, "exec"), "Successfully created the file");
    await respondOpenAi(server, prompt, options);
    const next = await respondOpenAi(server, userInputs(prompt, result), options);
    expect(callArgs(findToolCall(next, "exec")).code).toContain(path);
  });

  it("reports personal failure recovery with a retry boundary", async () => {
    const server = await startMockServer();

    const prompt =
      "Personal failure recovery check. Read FAILURE_RECOVERY_REQUEST.md and FAILURE_RECOVERY_EVIDENCE.md first. Then write ./personal-failure-recovery.txt with Completed, Failed step, Retry boundary, and Next step.";

    const firstBody = await readOpenAiPromptResponseText(server, prompt);
    expect(firstBody).toContain('"arguments":"{\\"path\\":\\"FAILURE_RECOVERY_REQUEST.md\\"}"');
    expect(firstBody).not.toContain("fully complete");

    const writeBody = await readOpenAiPromptResponseText(
      server,
      prompt,
      makeToolOutput(
        "# Failure recovery request\n\nRequired contract:\n1. Read FAILURE_RECOVERY_REQUEST.md.\n2. Read FAILURE_RECOVERY_EVIDENCE.md.\n3. Write ./personal-failure-recovery.txt.\n",
      ),
      makeUserInput(
        "# Failure recovery evidence\n\nCompleted: request reviewed and local evidence captured.\nFailed step: external calendar update was not attempted because explicit approval is missing.\nRetry boundary: do not retry the external step until approval is given.\nNext step: ask for approval before any external update.\n",
      ),
    );
    expectIncludes(
      writeBody,
      '"name":"write"',
      "personal-failure-recovery.txt",
      "Retry boundary: do not retry",
    );
    expect(writeBody).not.toContain("retry succeeded");

    const finalBody = await readOpenAiPromptResponseText(
      server,
      prompt,
      makeToolOutput(
        "Successfully wrote personal-failure-recovery.txt with the failed step and retry boundary.",
      ),
    );
    expectIncludes(finalBody, "PERSONAL-FAILURE-RECOVERY-OK", "Retry boundary: do not retry");
    expect(finalBody).not.toContain("fully complete");
  });

  it("injects one Anthropic overflow per session before planning the logical write", async () => {
    const server = await startMockServer();
    const body = {
      tools: CODE_MODE_TOOLS.map(({ name, parameters }) => ({ name, input_schema: parameters })),
      messages: [makeAnthropicUserText(`${compactionPrompt}\n${overflowPadding}`)],
    };

    const first = await postAnthropicMessages(server, body, "anthropic-overflow-a");
    expect(first.status).toBe(400);
    expect(await first.json()).toEqual({
      type: "error",
      error: {
        type: "invalid_request_error",
        code: "context_length_exceeded",
        message: "This model's maximum context length was exceeded.",
      },
    });

    const second = await postAnthropicMessages(server, body, "anthropic-overflow-a");
    expect(second.status).toBe(200);
    const content = requireArray(
      requireRecord(await second.json(), "Anthropic response").content,
      "content",
    );
    expect(content).toContainEqual(expect.objectContaining({ type: "tool_use", name: "exec" }));
    expect(await getJson(server, "/debug/last-request")).toMatchObject({
      plannedToolName: "write",
      plannedWireToolName: "exec",
    });

    const independent = await postAnthropicMessages(server, body, "anthropic-overflow-b");
    expect(independent.status).toBe(400);
  });

  it("excludes compaction summary requests from overflow injection", async () => {
    const server = await startMockServer();
    const initial = await postPlain(server, `${compactionPrompt}\n${overflowPadding}`, {
      model: "gpt-5.6-luna",
      client_metadata: { session_id: "compaction-summary" },
    });
    expect(initial.status).toBe(400);

    const response = await postResponses(server, {
      stream: false,
      model: "gpt-5.6-luna",
      input: checkpointInput(
        `QA-COMPACTION-BULKY-HISTORICAL-MARKER\n${overflowPadding}\nPreserve exact identifiers and current work.`,
      ),
    });

    expect(response.status).toBe(200);
    const summary = outputText(await response.json());
    expectCheckpointHeadings(summary);
    expectExcludes(
      summary,
      "QA-COMPACTION-DURABLE-MARKER",
      "QA-COMPACTION-BULKY-HISTORICAL-MARKER",
    );
  });

  it.each([
    {
      faultMode: "empty-output-once",
      markerPrefix: "QA-COMPACTION-EMPTY-OUTPUT-ONCE",
      recoveredMarker: emptySummaryMarker,
      reasoningOnly: false,
    },
    {
      faultMode: "reasoning-only-output-once",
      markerPrefix: "QA-COMPACTION-REASONING-ONLY-OUTPUT-ONCE",
      recoveredMarker: reasoningSummaryMarker,
      reasoningOnly: true,
    },
  ] as const)(
    "scopes $faultMode compaction faults to one scenario session",
    async ({ faultMode, markerPrefix, recoveredMarker, reasoningOnly }) => {
      const server = await startMockServer();
      const requestFor = (session: string) => ({
        model: "gpt-5.6-luna",
        input: checkpointInput(`${markerPrefix}-${session}\nretain current work`),
      });

      const expectFault = (response: unknown) => {
        if (reasoningOnly) {
          expect(JSON.stringify(response)).toContain("reasoning_compaction_summary_fault");
          expect(JSON.stringify(response)).not.toContain(recoveredMarker);
        } else {
          expect(outputText(response)).toBe("");
        }
      };
      expectFault(await openAiJson(server, requestFor("session-a")));
      const recovered = await openAiJson(server, requestFor("session-a"));
      const recoveredText = outputText(recovered);
      expectIncludes(
        recoveredText,
        recoveredMarker,
        `${markerPrefix}-session-a`,
        ...checkpointHeadings,
      );
      expectFault(await openAiJson(server, requestFor("session-b")));

      const requests = requireArray(
        await getJson(server, "/debug/requests"),
        "compaction output fault requests",
      ).map((request) => requireRecord(request, "compaction output fault request"));
      expect(requests.map((request) => request.compactionSummaryFaultMode)).toEqual([
        faultMode,
        "none",
        faultMode,
      ]);
      expect(requests.every((request) => request.requestKind === "compaction-summary")).toBe(true);
    },
  );

  it("keeps historical, durable, and unrelated compaction summaries separate", async () => {
    const server = await startMockServer();
    const summarize = async (conversation: string) => {
      const payload = await openAiJson(server, {
        input: checkpointInput(`${conversation}\nPreserve exact identifiers.`),
      });
      const summary = outputText(payload);
      expectCheckpointHeadings(summary);
      expect(summary).not.toContain("QA-COMPACTION-BULKY-HISTORICAL-MARKER");
      return summary;
    };
    const historical = await summarize(
      `QA-COMPACTION-BULKY-HISTORICAL-MARKER ${historicalPhrase} 10`,
    );
    expect(historical).toContain(historicalPhrase);
    expect(historical).not.toContain("QA-COMPACTION-DURABLE-MARKER");
    const durable = await summarize("Retain QA-COMPACTION-DURABLE-MARKER for the active task.");
    expect(durable).toContain("QA-COMPACTION-DURABLE-MARKER");
    const merged = await summarize(`${historical}\n${durable}`);
    expect(merged).toContain("QA-COMPACTION-DURABLE-MARKER");
    const unrelated = await summarize("A later unrelated scenario.");
    expect(unrelated).not.toContain("QA-COMPACTION-DURABLE-MARKER");
  });

  it("finishes the compaction scenario only for the canonical write target", async () => {
    const server = await startMockServer();
    const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    const replyFor = (call: Record<string, unknown>) =>
      openAiReply(
        server,
        userInputs(
          compactionPrompt,
          call,
          toolResult(callIdOf(call, "write"), JSON.stringify(compactionWriteResult)),
        ),
      );
    expect(await replyFor(write)).toBe("Protocol note: replay unsafe after write.");
    const bare = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult.value));
    expect(await openAiReply(server, userInputs(compactionPrompt, write, bare))).not.toBe(
      "Protocol note: replay unsafe after write.",
    );
    const otherTarget = {
      ...write,
      arguments: JSON.stringify({
        path: "other.txt",
        content: "Replay safety: unsafe after write.\n",
      }),
    };
    expect(await replyFor(otherTarget)).not.toBe("Protocol note: replay unsafe after write.");
  });

  it.each(["bare", "projected", "direct history"])(
    "keeps recovery open after a %s resume until the first ordered write arrives",
    async (mode) => {
      const server = await startMockServer();
      const options = { client_metadata: { session_id: "resume-before-replay" } };
      const write = functionCall("write", compactionWriteArgs, "retained");
      const receipt = toolResult(
        "retained",
        "Successfully wrote 35 bytes to compaction-retry-summary.txt",
      );
      const marker = "Protocol note: replay unsafe after write.";
      const answer = async (input: string | unknown[]) => {
        const response = await respondOpenAi(server, input, options);
        expectNoTool(response);
        return outputText(response);
      };
      const resume = "Continue after compaction.";
      const prior = "Summarize the ferry timetable.";
      const start =
        mode === "bare"
          ? resume
          : mode === "projected"
            ? project(`[user]\n${prior}`, resume)
            : userInputs(prior, resume);
      expect(await answer(start)).not.toBe(marker);
      if (mode === "bare") {
        expect(await answer([receipt])).not.toBe(marker);
      }
      expect(await answer([write, receipt])).toBe(marker);
      expect(await answer([receipt])).toBe(marker);
      expect(await answer(prior)).not.toBe(marker);
      expect(await answer([write, receipt])).not.toBe(marker);
    },
  );

  it("binds calls issued from projected history before accepting a retained write", async () => {
    const server = await startMockServer();
    const resume = (prompt: string) => project(`[user]\n${prompt}`, "Continue after compaction.");
    const read = { client_metadata: { session_id: "projected-read" }, tools: [READ_TOOL] };
    const prompt = resume("Tool continuity check: reread QA_MODEL_SWITCH.md and give both codes.");
    const call = findToolCall(await respondOpenAi(server, prompt, read), "read");
    expect(callArgs(call)).toEqual({ path: "QA_MODEL_SWITCH.md" });
    const marker = "Protocol note: replay unsafe after write.";
    const replay = (write: Record<string, unknown>) => [
      write,
      toolResult(
        callIdOf(write, "write"),
        "Successfully wrote 35 bytes to compaction-retry-summary.txt",
      ),
    ];
    const retained = functionCall("write", compactionWriteArgs, "retained");
    expect(await openAiReply(server, replay(retained), read)).not.toBe(marker);

    const compacted = { client_metadata: { session_id: "projected-write" } };
    const write = findToolCall(
      await respondOpenAi(server, resume(compactionPrompt), compacted),
      "write",
    );
    expect(callArgs(write)).toEqual(compactionWriteArgs);
    expect(await openAiReply(server, replay(retained), compacted)).not.toBe(marker);
    expect(await openAiReply(server, replay(write), compacted)).toBe(marker);
  });

  it("restores only a complete current write replay on the first request", async () => {
    const server = await startMockServer();
    const write = functionCall("write", compactionWriteArgs, "initial-write");
    const receipt = toolResult(
      "initial-write",
      "Successfully wrote 35 bytes to compaction-retry-summary.txt",
    );
    const replay = userInputs(compactionPrompt, write, receipt);
    const marker = "Protocol note: replay unsafe after write.";
    for (const [index, input] of [
      userInputs(write, compactionPrompt, receipt),
      userInputs(compactionPrompt, receipt, write),
      userInputs(compactionPrompt, receipt),
      userInputs(compactionPrompt, write, { ...receipt, call_id: "different" }),
      userInputs(compactionPrompt, { ...write, arguments: "{}" }, receipt),
      userInputs(compactionPrompt, write, { ...receipt, is_error: true }),
      userInputs(compactionPrompt, write, {
        ...receipt,
        output: JSON.stringify(compactionWriteResult.value),
      }),
    ].entries()) {
      const response = await respondOpenAi(server, input, {
        client_metadata: { session_id: `invalid-${index}` },
      });
      expectNoTool(response);
      expect(outputText(response)).not.toBe(marker);
    }
    const historical = "QA-COMPACTION-BULKY-HISTORICAL-MARKER";
    expectNoTool(
      await respondOpenAi(server, historical, { client_metadata: { session_id: "history" } }),
    );
    expect(
      await openAiReply(server, userInputs(historical, write, receipt), {
        client_metadata: { session_id: "historical-replay" },
      }),
    ).not.toBe(marker);
    expect(
      await openAiReply(
        server,
        userInputs("Retain QA-COMPACTION-DURABLE-MARKER.", write, receipt),
        { client_metadata: { session_id: "durable-replay" } },
      ),
    ).toBe(marker);
    const cold = { client_metadata: { session_id: "compacted-direct" } };
    expect(await openAiReply(server, [receipt], cold)).not.toBe(marker);
    const unrelated = { client_metadata: { session_id: "separate-task" } };
    const otherTask = userInputs("A separate task.", write, receipt);
    expect(await openAiReply(server, otherTask, unrelated)).not.toBe(marker);
    expect(await openAiReply(server, [receipt], unrelated)).not.toBe(marker);
    expect(await openAiReply(server, [write, receipt], cold)).toBe(marker);
    expect(await openAiReply(server, [receipt], cold)).toBe(marker);
    const afterSummary = { client_metadata: { session_id: "after-summary" } };
    expectCheckpointHeadings(
      await openAiReply(server, checkpointInput(compactionPrompt), afterSummary),
    );
    expect(await openAiReply(server, replay, afterSummary)).toBe(marker);
    const first = await respondOpenAi(server, replay);
    expectNoTool(first);
    expect(outputText(first)).toBe(marker);
    expect(await openAiReply(server, [receipt])).toBe(marker);
    await respondOpenAi(server, "Reply with exact marker: NEW-TASK");
    expect(await openAiReply(server, replay)).not.toBe(marker);
    const next = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    const late = await respondOpenAi(server, replay);
    expectNoTool(late);
    expect(outputText(late)).not.toBe(marker);
    expect(await openAiReply(server, [{ ...receipt, call_id: callIdOf(next, "write") }])).toBe(
      marker,
    );
  });

  it.each(["guest", "guest text blocks", "native"])(
    "restores an echoed %s write or wait after restart",
    async (surface) => {
      const server = await startMockServer();
      const native = surface === "native";
      const options = (session_id: string) => ({
        tools: native ? NATIVE_CODE_MODE_TOOLS : CODE_MODE_TOOLS,
        client_metadata: { session_id },
      });
      const exec = outputItem(await respondOpenAi(server, compactionPrompt, options("original")));
      const call_id = callIdOf(exec, "exec");
      const waiting = JSON.stringify({ status: "waiting", runId: "write-1" });
      const pending = native
        ? {
            type: "custom_tool_call_output",
            call_id,
            output: "Script running with cell ID write-1\nWall time 0.1 seconds\nOutput:\n",
          }
        : toolResult(call_id, surface === "guest text blocks" ? [textBlock(waiting)] : waiting);
      const result = native
        ? {
            type: "custom_tool_call_output",
            call_id,
            output: [
              textBlock("Script completed\nOutput:\n"),
              textBlock(
                JSON.stringify("Successfully wrote 35 bytes to compaction-retry-summary.txt"),
              ),
            ],
          }
        : toolResult(call_id, JSON.stringify(compactionWriteResult.value));
      const marker = "Protocol note: replay unsafe after write.";
      const lateRead = options("late-read");
      const root = outputItem(await respondOpenAi(server, compactionPrompt, lateRead));
      const read = functionCall("read", { path: "before.txt" }, "previous-read");
      const stale = { ...toolResult("previous-read", "previous task"), is_error: true };
      const issued = { ...pending, call_id: callIdOf(root, "exec") };
      const mixed = userInputs(read, compactionPrompt, issued, stale);
      const poll = findToolCall(await respondOpenAi(server, mixed, lateRead), "wait");
      expect(findToolCall(await respondOpenAi(server, [issued], lateRead), "wait")).toEqual(poll);
      const settled = toolResult(`${callIdOf(poll, "wait")}|${String(poll.id)}`, result.output);
      expect(
        await openAiReply(server, userInputs(read, compactionPrompt, settled, stale), lateRead),
      ).toBe(marker);
      expect((await readDebug(server)).toolOutputCallId).toBe(settled.call_id);

      const full = userInputs(compactionPrompt, exec, result);
      expect(await openAiReply(server, full, options("direct"))).toBe(marker);
      expect(await openAiReply(server, [result], options("direct"))).toBe(marker);
      const withoutWait = (sessionId: string) => ({
        ...options(sessionId),
        tools: options(sessionId).tools.filter((tool) => tool.name !== "wait"),
      });
      expect(await openAiReply(server, [result], withoutWait("original"))).toBe(marker);
      expect(await openAiReply(server, full, withoutWait("cold-no-wait"))).toBe(marker);

      const durable = userInputs("Retain QA-COMPACTION-DURABLE-MARKER.", exec, pending);
      const resumedContext = options("delayed-checkpoint");
      expectNoTool(await respondOpenAi(server, [exec, pending], resumedContext));
      const recovered = findToolCall(await respondOpenAi(server, durable, resumedContext), "wait");
      expectNoTool(await respondOpenAi(server, [pending], withoutWait("delayed-checkpoint")));
      expect(findToolCall(await respondOpenAi(server, [pending], resumedContext), "wait")).toEqual(
        recovered,
      );
      findToolCall(await respondOpenAi(server, durable, options("durable-wait")), "wait");
      const running = userInputs(compactionPrompt, exec, pending);
      const afterSummary = options("after-summary");
      expectCheckpointHeadings(
        await openAiReply(server, checkpointInput(compactionPrompt), afterSummary),
      );
      const rootAgain = { ...pending, call_id: `${call_id}|${String(exec.id)}` };
      for (const [input, session] of [
        [[result, rootAgain], options("original")],
        [[...full, rootAgain], afterSummary],
      ] as const) {
        const conflict = await respondOpenAi(server, [...input], session);
        expectNoTool(conflict);
        expect(outputText(conflict)).toBe("");
      }
      expect(await openAiReply(server, [result], afterSummary)).not.toBe(marker);
      findToolCall(await respondOpenAi(server, running, afterSummary), "wait");
      const wait = findToolCall(await respondOpenAi(server, running, options("waiting")), "wait");
      expect(
        findToolCall(await respondOpenAi(server, [rootAgain], options("waiting")), "wait"),
      ).toEqual(wait);
      const resumed = toolResult(callIdOf(wait, "wait"), result.output);
      const coldRoot = options("cold-root-retry");
      const closedRoot = [...running, wait, resumed, rootAgain];
      expect(await openAiReply(server, closedRoot, options("waiting"))).toBe(marker);
      expect((await readDebug(server)).toolOutputCallId).toBe(resumed.call_id);
      expect(await openAiReply(server, [resumed], withoutWait("waiting"))).toBe(marker);
      const inFlight = options("cold-wait-issued");
      expectNoTool(await respondOpenAi(server, [...running, wait], inFlight));
      expect((await readDebug(server)).echoedWaitCallId).toBe(resumed.call_id);
      expect(await openAiReply(server, [resumed], inFlight)).toBe(marker);
      expectNoTool(await respondOpenAi(server, [...running, wait, rootAgain], coldRoot));
      expect((await readDebug(server)).echoedWaitCallId).toBe(resumed.call_id);
      expect(await openAiReply(server, [resumed], coldRoot)).toBe(marker);
      const warmSession = options("warm-root-retry");
      const warm = findToolCall(await respondOpenAi(server, running, warmSession), "wait");
      expectNoTool(await respondOpenAi(server, [...running, warm, rootAgain], warmSession));
      expect((await readDebug(server)).echoedWaitCallId).toBe(callIdOf(warm, "wait"));
      expect(
        await openAiReply(server, [toolResult(callIdOf(warm, "wait"), result.output)], warmSession),
      ).toBe(marker);
      const stripped = options("cold-no-item");
      expectNoTool(
        await respondOpenAi(server, [...running, { ...wait, id: undefined }, rootAgain], stripped),
      );
      const recoveredWait = findToolCall(
        await respondOpenAi(server, [rootAgain], stripped),
        "wait",
      );
      expect(callIdOf(recoveredWait, "wait")).toBe(resumed.call_id);
      const composite = (id: string) => toolResult(`${resumed.call_id}|${id}`, result.output);
      expect(await openAiReply(server, [composite("forged")], stripped)).not.toBe(marker);
      expect(await openAiReply(server, [composite(String(recoveredWait.id))], stripped)).toBe(
        marker,
      );
      expect(await openAiReply(server, closedRoot, options("closed-root"))).toBe(marker);
      expect((await readDebug(server)).toolOutputCallId).toBe(resumed.call_id);
      for (const [index, alias] of [
        { tool_call_id: call_id },
        { tool_use_id: `${call_id}|${String(exec.id)}` },
      ].entries()) {
        const receipt = { ...pending, call_id: undefined, ...alias };
        const replay = userInputs(compactionPrompt, exec, receipt, wait, resumed);
        expect(await openAiReply(server, replay, options("alias-" + index))).toBe(marker);
      }
      for (const [index, invalid] of [
        { call_id: undefined, tool_use_id: `${call_id}|wrong-item` },
        { call_id: "different", tool_call_id: call_id },
      ].entries()) {
        const receipt = { ...pending, ...invalid };
        const replay = userInputs(compactionPrompt, exec, receipt, wait, resumed);
        expect(await openAiReply(server, replay, options("wrong-alias-" + index))).not.toBe(marker);
      }
      for (const [index, input] of [
        userInputs(exec, ferryPrompt, pending),
        userInputs(exec, pending, ferryPrompt),
        userInputs(exec, ferryPrompt, "Continue after compaction.", pending),
      ].entries()) {
        const late = options("late-pending-" + index);
        expectFerryReply(await respondOpenAi(server, input, late));
        expect(await openAiReply(server, [result], late)).not.toBe(marker);
      }
      for (const [index, partialReplay] of [
        [...running, ferryPrompt],
        [exec, ferryPrompt],
        [pending, ferryPrompt],
        [ferryPrompt, pending],
        [ferryPrompt, "Continue after compaction."],
      ].entries()) {
        const late = options("late-wait-" + index);
        const lateWait = findToolCall(await respondOpenAi(server, running, late), "wait");
        const lateResult = toolResult(callIdOf(lateWait, "wait"), result.output);
        expectFerryReply(
          await respondOpenAi(server, userInputs(...partialReplay, lateWait, lateResult), late),
        );
        expect(await openAiReply(server, [lateResult], late)).not.toBe(marker);
      }
      const resume = options("genuine-resume");
      const original = findToolCall(await respondOpenAi(server, running, resume), "wait");
      const resumeResult = toolResult(callIdOf(original, "wait"), result.output);
      expect(
        await openAiReply(
          server,
          userInputs(...running, "Continue after compaction.", original, resumeResult),
          resume,
        ),
      ).toBe(marker);
      const redelivery = options("pending-redelivery");
      expect(await openAiReply(server, [...running, rootAgain, wait, resumed], redelivery)).toBe(
        marker,
      );
      expect(await openAiReply(server, [resumed], redelivery)).toBe(marker);
      const premature = options("premature-wait");
      const unordered = await respondOpenAi(
        server,
        userInputs(compactionPrompt, wait, exec, pending, wait, resumed),
        premature,
      );
      expectNoTool(unordered);
      expect(outputText(unordered)).toBe("");
      expect(await openAiReply(server, [resumed], premature)).not.toBe(marker);
      expect(exec.id).toEqual(expect.any(String));
      const otherRoot = userInputs(
        compactionPrompt,
        { ...exec, id: "other-root" },
        { ...pending, call_id: `${call_id}|other-root` },
        wait,
        resumed,
      );
      expect(await openAiReply(server, otherRoot, options("waiting"))).toBe("");
      const field = native ? "input" : "arguments";
      const changed = String(exec[field]).replace("compaction-retry-summary.txt", "other.txt");
      expect(changed).toContain("other.txt");
      const otherFile = { ...exec, [field]: changed };
      const retargeted = await respondOpenAi(
        server,
        userInputs(
          compactionPrompt,
          { ...otherFile, id: "different" },
          {
            ...pending,
            call_id: `${call_id}|different`,
          },
        ),
        options("direct"),
      );
      expectNoTool(retargeted);
      expect(outputText(retargeted)).toBe("");
      for (const replay of [
        [otherFile, wait, resumed],
        [otherFile, resumed],
        [otherFile, exec, pending, wait, resumed],
      ]) {
        expect(await openAiReply(server, replay, options("waiting"))).toBe("");
      }
      expect(await openAiReply(server, [exec, wait, resumed], options("waiting"))).toBe(marker);
      const otherWait = { ...wait, id: "other-wait" };
      expect(await openAiReply(server, [...running, otherWait, resumed], options("waiting"))).toBe(
        "",
      );
      const wrongTarget = {
        ...wait,
        arguments: JSON.stringify(native ? { cell_id: "other" } : { runId: "other" }),
      };
      expect(await openAiReply(server, [wrongTarget, resumed], options("waiting"))).toBe("");
      const stillPending = toolResult(
        callIdOf(wait, "wait"),
        native
          ? "Script running with cell ID write-1\nWall time 0.080 seconds (code-mode 0.081 seconds; overhead -0.001 seconds)\nOutput:\n"
          : pending.output,
      );
      const redirected = toolResult(
        callIdOf(wait, "wait"),
        native
          ? "Script running with cell ID other\nWall time 0.1 seconds\nOutput:\n"
          : JSON.stringify({ status: "waiting", runId: "other" }),
      );
      const changedRoot = { ...pending, output: redirected.output };
      for (const replay of [
        [exec, changedRoot, wait, resumed],
        [{ ...changedRoot, call_id: `${call_id}|${String(exec.id)}` }, resumed],
        [{ ...pending, isError: true }, resumed],
      ]) {
        expect(await openAiReply(server, replay, options("waiting"))).toBe("");
      }
      const fresh = options("fresh-write");
      for (const prior of [
        [pending, changedRoot],
        [changedRoot, pending],
      ]) {
        const conflict = userInputs(compactionPrompt, exec, ...prior, wait, resumed);
        expect(await openAiReply(server, conflict, fresh)).toBe("");
        expect(await openAiReply(server, [resumed], fresh)).not.toBe(marker);
      }
      expect(await openAiReply(server, [...running, wait, resumed], fresh)).toBe(marker);
      const unrelated = { ...changedRoot, call_id: "unrelated" };
      expect(await openAiReply(server, [unrelated, pending, resumed], options("waiting"))).toBe(
        marker,
      );
      const rejected = await respondOpenAi(server, [redirected], options("waiting"));
      expectNoTool(rejected);
      expect(outputText(rejected)).toBe("");
      const chain = [...running, wait, stillPending];
      expectNoTool(await respondOpenAi(server, chain, options("waiting")));
      const polling = options("polling");
      const second = findToolCall(await respondOpenAi(server, chain, polling), "wait");
      expect(callIdOf(second, "wait")).not.toBe(callIdOf(wait, "wait"));
      const retry = { ...stillPending, call_id: `${stillPending.call_id}|${String(wait.id)}` };
      expect(findToolCall(await respondOpenAi(server, [retry], polling), "wait")).toEqual(second);
      expect(findToolCall(await respondOpenAi(server, [pending], polling), "wait")).toEqual(wait);
      const done = toolResult(callIdOf(second, "wait"), result.output);
      const coldPoll = options("cold-poll-retry");
      for (const session of [coldPoll, polling]) {
        expectNoTool(await respondOpenAi(server, [...chain, second, retry], session));
        expect((await readDebug(server)).echoedWaitCallId).toBe(done.call_id);
      }
      expect(await openAiReply(server, [done], coldPoll)).toBe(marker);
      const closedPoll = [...chain, second, done, retry];
      expect(await openAiReply(server, closedPoll, options("closed-poll"))).toBe(marker);
      expect(await openAiReply(server, closedPoll, polling)).toBe(marker);
      expect(await openAiReply(server, [done, rootAgain], polling)).toBe(marker);
      expect((await readDebug(server)).toolOutputCallId).toBe(done.call_id);
      expectNoTool(await respondOpenAi(server, [rootAgain], polling));
      const plain = { ...functionCall("write", compactionWriteArgs, call_id), id: exec.id };
      const direct = toolResult(
        call_id,
        "Successfully wrote 35 bytes to compaction-retry-summary.txt",
      );
      for (const replay of [
        [resumed, done],
        [done, resumed],
        [plain, direct],
      ]) {
        const conflict = await respondOpenAi(server, replay, polling);
        expectNoTool(conflict);
        expect(outputText(conflict)).toBe("");
      }
      for (const invalid of [wrongTarget, otherWait]) {
        const replay = [...running, invalid, stillPending, second, done];
        expect(await openAiReply(server, replay, polling)).toBe("");
        expect(await openAiReply(server, [invalid, done], polling)).toBe("");
      }
      expect(await openAiReply(server, [redirected, done], polling)).toBe("");
      for (const flag of ["isError", "is_error"]) {
        const cold = options("flagged-target-" + flag);
        const replay = [...running, wrongTarget, second];
        const conflict = await respondOpenAi(
          server,
          [...replay, { ...stillPending, [flag]: true }, done],
          cold,
        );
        expectNoTool(conflict);
        expect(outputText(conflict)).toBe("");
        expect(await openAiReply(server, [done], cold)).not.toBe(marker);
        const unrelatedPoll = { ...redirected, [flag]: true };
        expect(await openAiReply(server, [...replay, unrelatedPoll, done], cold)).toBe(marker);
      }
      const restored = options("restored-chain");
      for (const earlier of [
        [wrongTarget, stillPending],
        [wrongTarget, stillPending, pending],
        [wait, redirected, exec, rootAgain],
        [wait, stillPending, second, resumed, rootAgain],
        [resumed, wait],
        [{ ...resumed, call_id: `${resumed.call_id}|${String(wait.id)}` }, wait],
        [wait, resumed],
        [wait, redirected],
        [wait, { ...stillPending, call_id: `${stillPending.call_id}|wrong-item` }],
        [wait, { ...redirected, call_id: `${redirected.call_id}|wrong-item` }],
      ]) {
        const invalid = await respondOpenAi(
          server,
          [...running, ...earlier, second, done],
          restored,
        );
        expectNoTool(invalid);
        expect(outputText(invalid)).toBe("");
        expect(await openAiReply(server, [done], restored)).not.toBe(marker);
      }
      const echoed = options("echoed-second");
      expect(await openAiReply(server, [...chain, second, rootAgain, second, done], echoed)).toBe(
        marker,
      );
      expect(await openAiReply(server, [resumed, done], echoed)).toBe("");
      const pendingWithItemId = {
        ...stillPending,
        call_id: `${stillPending.call_id}|${String(wait.id)}`,
      };
      const priorWait = [...running, wait, pendingWithItemId, second, done];
      expect(await openAiReply(server, priorWait, restored)).toBe(marker);
      expect(await openAiReply(server, [redirected, done], restored)).toBe("");
      expect(await openAiReply(server, [...chain, second, done], restored)).toBe(marker);
      expect(await openAiReply(server, [resumed, done], restored)).toBe("");
      expect(await openAiReply(server, [resumed, done], polling)).toBe("");
      for (const invalid of [wrongTarget, otherWait]) {
        expect(await openAiReply(server, [invalid, done], restored)).toBe("");
      }
      expect(await openAiReply(server, [resumed], restored)).toBe(marker);
      expect(await openAiReply(server, [done], restored)).toBe(marker);
      expect(await openAiReply(server, [...chain, second, done], polling)).toBe(marker);
      expect(await openAiReply(server, [done], polling)).toBe(marker);
      expect(await openAiReply(server, [resumed], polling)).toBe(marker);
      expect(await openAiReply(server, [resumed], options("waiting"))).toBe(marker);
      expect(await openAiReply(server, [...running, wait, resumed], options("resumed"))).toBe(
        marker,
      );
      expect(await openAiReply(server, [resumed], options("resumed"))).toBe(marker);
      const forged = { ...resumed, call_id: `${resumed.call_id}|other-item` };
      expect(
        await openAiReply(
          server,
          [...running, { ...wait, id: "other-item" }, forged],
          options("resumed"),
        ),
      ).not.toBe(marker);
      expect(wait.id).toEqual(expect.any(String));
      const withItem = { ...resumed, call_id: `${resumed.call_id}|${String(wait.id)}` };
      expect(await openAiReply(server, [otherWait, withItem], options("resumed"))).toBe("");
      expect(await openAiReply(server, [withItem], options("resumed"))).toBe(marker);
      const compacted = options("compacted");
      expectNoTool(await respondOpenAi(server, [exec, pending], options("no-task-pending")));
      expect(await openAiReply(server, [exec, result], compacted)).toBe(marker);
      expect(await openAiReply(server, [result], compacted)).toBe(marker);
      expect(await openAiReply(server, [...running, wait, withItem], options("combined"))).toBe(
        marker,
      );
      expect(await openAiReply(server, [resumed], options("combined"))).toBe(marker);
      for (const [index, input] of [
        userInputs(compactionPrompt, pending, exec, wait, resumed),
        userInputs(compactionPrompt, exec, wait, pending, resumed),
        userInputs(exec, compactionPrompt, pending, wait, resumed),
        userInputs(compactionPrompt, exec, { ...pending, isError: true }, wait, resumed),
      ].entries()) {
        expect(await openAiReply(server, input, options("invalid-" + index))).not.toBe(marker);
      }
    },
  );

  it.each([
    "no output",
    "previous read",
    "omitted read",
    "late write",
    "omitted call",
    "late resume",
    "resume after receipt",
    "already completed",
  ])("retires a pending write for an authored follow-up (%s)", async (order) => {
    const server = await startMockServer();
    const options = { client_metadata: { session_id: "pending-then-ferry" } };
    const write = findToolCall(await respondOpenAi(server, compactionPrompt, options), "write");
    const late = toolResult(
      callIdOf(write, "write"),
      "Successfully wrote 35 bytes to compaction-retry-summary.txt",
    );
    if (order === "already completed") {
      expect(await openAiReply(server, userInputs(compactionPrompt, late), options)).toBe(
        "Protocol note: replay unsafe after write.",
      );
    }
    const input =
      order === "previous read"
        ? userInputs(
            "Read the file.",
            functionCall("read", { path: "before.txt" }, "before"),
            toolResult("before", "old"),
            ferryPrompt,
          )
        : order === "late write"
          ? userInputs(compactionPrompt, write, ferryPrompt, late)
          : order === "resume after receipt"
            ? userInputs(ferryPrompt, late, "Continue after compaction.")
            : order === "late resume"
              ? userInputs(write, ferryPrompt, "Continue after compaction.", late)
              : order === "no output"
                ? userInputs(ferryPrompt)
                : userInputs(
                    ferryPrompt,
                    order === "omitted read" ? toolResult("before", "old") : late,
                  );
    expectFerryReply(await respondOpenAi(server, input, options));

    const after = await respondOpenAi(server, [late], options);
    expectNoTool(after);
    expect(outputText(after)).not.toBe("Protocol note: replay unsafe after write.");
  });

  it.each(["success", "failure"])(
    "starts one replacement write when its predecessor reports %s",
    async (outcome) => {
      const server = await startMockServer();
      const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
      const success = (call: Record<string, unknown>) =>
        toolResult(callIdOf(call, "write"), JSON.stringify(compactionWriteResult));
      const late =
        outcome === "success"
          ? success(write)
          : toolResult(callIdOf(write, "write"), JSON.stringify({ status: "failed" }));
      const kickoff = userInputs(write, compactionPrompt, late);
      const replacement = findToolCall(await respondOpenAi(server, kickoff), "write");
      const id = callIdOf(replacement, "write");
      const current =
        outcome === "success" ? toolResult(id, compactionNoChange) : success(replacement);
      expect(id).not.toBe(late.call_id);
      expect(await openAiReply(server, [toolResult(id, compactionNoChange + " Unverified.")])).toBe(
        "",
      );
      if (outcome === "failure") {
        expect(await openAiReply(server, [toolResult(id, compactionNoChange)])).toBe("");
      }
      for (const input of [kickoff, [late]]) {
        const replay = await respondOpenAi(server, input);
        expectNoTool(replay);
        expect(outputText(replay)).toBe("");
      }
      expect(await openAiReply(server, [current])).toBe(
        "Protocol note: replay unsafe after write.",
      );
    },
  );

  it.each(["separate", "bundled"])(
    "retains a confirmed write across a failed replacement (%s)",
    async (order) => {
      const server = await startMockServer();
      const start = async (input: unknown = compactionPrompt) =>
        findToolCall(await respondOpenAi(server, input), "write");
      const first = await start();
      const marker = "Protocol note: replay unsafe after write.";
      const created = toolResult(callIdOf(first, "write"), JSON.stringify(compactionWriteResult));
      expect(await openAiReply(server, [created])).toBe(marker);
      const second = await start();
      const failed = toolResult(callIdOf(second, "write"), JSON.stringify({ status: "failed" }));
      if (order === "separate") {
        expect(await openAiReply(server, [failed])).toBe("");
      }
      const third = await start(
        order === "separate" ? compactionPrompt : userInputs(second, compactionPrompt, failed),
      );
      const current = toolResult(callIdOf(third, "write"), compactionNoChange);
      expect(current.call_id).not.toBe(failed.call_id);
      expect(await openAiReply(server, [created])).toBe("");
      expect(await openAiReply(server, [current])).toBe(marker);
    },
  );

  it("requires a confirmed write before accepting unchanged bytes on replacement", async () => {
    const server = await startMockServer();
    const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    const id = callIdOf(write, "write");
    expect(await openAiReply(server, [toolResult(id, compactionNoChange)])).toBe("");
    const created = toolResult(id, "Successfully wrote 35 bytes to compaction-retry-summary.txt");
    const marker = "Protocol note: replay unsafe after write.";
    expect(await openAiReply(server, [created])).toBe(marker);
    const next = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    const current = toolResult(callIdOf(next, "write"), compactionNoChange);
    expect(current.call_id).not.toBe(id);
    expect(await openAiReply(server, [created])).toBe("");
    expect(await openAiReply(server, [current])).toBe(marker);
    const pending = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    const replacement = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    const pendingId = callIdOf(pending, "write");
    const replacementId = callIdOf(replacement, "write");
    expect(replacementId).not.toBe(pendingId);
    expect(await openAiReply(server, [toolResult(pendingId, compactionNoChange)])).toBe("");
    expect(await openAiReply(server, [toolResult(replacementId, compactionNoChange)])).toBe(marker);
  });

  it("credits a late predecessor only for the pending replacement's identical write", async () => {
    const server = await startMockServer();
    for (const mode of ["late", "batch", "failed", "superseded"]) {
      const options = { client_metadata: { session_id: "compaction-" + mode } };
      const start = async () =>
        findToolCall(await respondOpenAi(server, compactionPrompt, options), "write");
      const first = await start();
      const previous = callIdOf(first, "write");
      const next = await start();
      const id = callIdOf(mode === "superseded" ? await start() : next, "write");
      expect(id).not.toBe(previous);
      const created = toolResult(
        previous,
        "Successfully wrote 35 bytes to compaction-retry-summary.txt",
      );
      const unchanged = toolResult(id, compactionNoChange);
      const checkWrite = (input: unknown) => openAiReply(server, input, options);
      expect(await checkWrite([unchanged])).toBe("");
      expect(await checkWrite([{ ...created, call_id: previous + "|other" }])).toBe("");
      expect(await checkWrite([{ ...first, arguments: "{}" }, created])).toBe("");
      expect(await checkWrite([unchanged])).toBe("");
      if (mode === "failed") {
        expect(await checkWrite([{ ...created, is_error: true }])).toBe("");
      }
      if (mode !== "batch") {
        expect(await checkWrite([created])).toBe("");
        expect(await checkWrite([{ ...created, call_id: previous + "|" + String(first.id) }])).toBe(
          "",
        );
      }
      expect(await checkWrite(mode === "batch" ? [created, unchanged] : [unchanged])).toBe(
        mode === "late" || mode === "batch" ? "Protocol note: replay unsafe after write." : "",
      );
    }
  });

  it("keeps the first write through a receipt-free resume", async () => {
    const server = await startMockServer();
    const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    const resumed = await respondOpenAi(server, "Continue after compaction.");
    expectNoTool(resumed);
    expect(outputText(resumed)).toBe("");
    const receipt = toolResult(
      callIdOf(write, "write"),
      "Successfully wrote 35 bytes to compaction-retry-summary.txt",
    );
    expect(await openAiReply(server, [receipt])).toBe("Protocol note: replay unsafe after write.");
  });

  it.each([
    ["pending", true, true],
    ["completed", true, true],
    ["failed", true, true],
    ["completed", false, true],
    ["failed", false, true],
    ["completed", true, false],
    ["completed", false, false],
    ["failed", false, false],
  ] as const)(
    "keeps a %s write when an older read reports last (echo write %s, read %s)",
    async (state, echoWrite, echoRead) => {
      const server = await startMockServer();
      const read = findToolCall(await respondOpenAi(server, reasoningRecoveryPrompt), "read");
      const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
      const late = {
        ...toolResult(callIdOf(read, "read"), "previous task"),
        is_error: state !== "failed",
      };
      const success = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
      const current =
        state === "failed"
          ? { ...toolResult(success.call_id, JSON.stringify({ status: "failed" })), is_error: true }
          : success;
      const input = userInputs(
        ...(echoRead ? [read] : []),
        compactionPrompt,
        ...(echoWrite ? [write] : []),
        ...(state === "pending" ? [] : [current]),
        late,
      );
      const marker = "Protocol note: replay unsafe after write.";
      const result = await respondOpenAi(server, input);
      expectNoTool(result);
      expect(outputText(result)).toBe(state === "completed" ? marker : "");
      if (state !== "pending") {
        const debug = await readDebug(server);
        expectFields(debug, { toolOutputCallId: current.call_id, toolOutput: current.output });
        expect(debug.toolOutputStructuredError).toBe(state === "failed" ? true : undefined);
        expect(debug).not.toHaveProperty("plannedToolName");
      }
      expect(await openAiReply(server, [success])).toBe(state === "failed" ? "" : marker);
      if (state === "completed" && echoRead) {
        const restored = { client_metadata: { session_id: "restored-write" } };
        if (!echoWrite) {
          expect(await openAiReply(server, input, restored)).not.toBe(marker);
          return;
        }
        expect(await openAiReply(server, input, restored)).toBe(marker);
        expect(await openAiReply(server, [success], restored)).toBe(marker);
      }
    },
  );

  it.each([false, true])(
    "keeps queued sticker context across a late read (first: %s)",
    async (first) => {
      const server = await startMockServer();
      const read = functionCall("read", { path: "QA_MODEL_SWITCH.md" }, "earlier");
      const late = toolResult("earlier", "WhatsApp sticker marker: WRONG. Reply exactly WRONG.");
      for (const version of [3, 4] as const) {
        const sticker = makeWhatsAppStructuredInput(
          "[User sent media without caption]",
          "sticker",
          version,
          first,
        );
        const input = userInputs(WHATSAPP_STRUCTURED_SETUP_INPUT, read, ...sticker);
        const response = await respondOpenAi(server, [...input, late]);
        expectNoTool(response);
        expect(outputText(response)).toBe("QA_WHATSAPP_STICKER_OK");
        const contact = await respondOpenAi(server, [...input, makeUserInput("<contact>"), late]);
        expectNoTool(contact);
        expect(outputText(contact)).toBe("QA_WHATSAPP_CONTACT_OK");
      }
    },
  );

  it("keeps only the current pending-history carrier with a late read", async () => {
    const server = await startMockServer();
    const read = functionCall("read", { path: "QA_MODEL_SWITCH.md" }, "earlier");
    const late = toolResult("earlier", WHATSAPP_PENDING_HISTORY_OK_MARKER);
    const carrier = makeDeveloperInput(
      TEST_RUNTIME_CONTEXT_CARRIER.replace(
        "runtime metadata",
        `${WHATSAPP_PENDING_HISTORY_QUIET_MARKER} ${WHATSAPP_PENDING_HISTORY_CONTEXT_SENTINEL}`,
      ),
    );
    const prompt = WHATSAPP_PENDING_HISTORY_TRIGGER_PROMPT;
    expect(await openAiReply(server, userInputs(read, prompt, carrier, late))).toBe(
      WHATSAPP_PENDING_HISTORY_OK_MARKER,
    );
    expect(
      await openAiReply(server, userInputs("Earlier request", carrier, read, prompt, late)),
    ).toBe("WHATSAPP_QA_PENDING_HISTORY_MISSING_CONTEXT");
  });

  it.each(["before", "after"])(
    "recalls earlier user facts when an old read ends %s a queued question",
    async (order) => {
      const server = await startMockServer();
      const read = functionCall("read", { path: "QA_MODEL_SWITCH.md" }, "old");
      const late = toolResult("old", "QA canary code is WRONG-1. Read code: aaaaaaaa-1111");
      const question = "What was the QA canary code?";
      const response = await respondOpenAi(
        server,
        userInputs(
          "The QA canary code is ALPHA-7. Reply exactly `OLD-REPLY`.",
          read,
          ...(order === "before" ? [late, question] : [question, late]),
        ),
      );
      expectNoTool(response);
      expect(outputText(response)).toBe("Protocol note: the QA canary code was ALPHA-7.");
    },
  );

  it.each(["direct", "resume", "sender", "between", "catalog", "restored", "late", "late resume"])(
    "retains a replacement's paired read while retiring the pending write (%s)",
    async (mode) => {
      const server = await startMockServer();
      const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
      const options = mode === "restored" ? { client_metadata: { session_id: "new-session" } } : {};
      const args = { path: "QA_MODEL_SWITCH.md" };
      const read =
        mode === "catalog"
          ? functionCall("dispatch_action", { id: "read", args }, "fresh")
          : functionCall("read", args, "fresh");
      const receipt = toolResult("fresh", "Read code: bbbbbbbb-2222");
      const input = userInputs("Read QA_MODEL_SWITCH.md first.", read, receipt);
      if (mode === "resume" || mode === "between") {
        input.splice(mode === "between" ? 2 : 3, 0, ...userInputs("Continue after compaction."));
      }
      if (mode === "sender") {
        input.push(
          ...userInputs(
            '<external_openclaw_current_sender>{"sender":{"id":"qa"}}</external_openclaw_current_sender>',
            '[user sender={"id":"qa"}]\nContinue after compaction.',
          ),
        );
      }
      const late = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
      if (mode.startsWith("late")) {
        input.push(late);
        if (mode === "late resume") {
          input.push(...userInputs("Continue after compaction."));
        }
      }
      const result = await respondOpenAi(server, input, options);
      expectNoTool(result);
      expect(outputText(result)).toContain("bbbbbbbb-2222");
      for (const replay of [[late], userInputs(compactionPrompt, write, late)]) {
        const after = await respondOpenAi(server, replay, options);
        expectNoTool(after);
        expect(outputText(after)).not.toBe("Protocol note: replay unsafe after write.");
      }
    },
  );

  it.each(["retired", "mismatched", "conflicting"])(
    "preserves the pending write when a %s read echoes after a matching request",
    async (mode) => {
      const server = await startMockServer();
      const prompt = "Read QA_MODEL_SWITCH.md first.";
      const read =
        mode === "retired"
          ? findToolCall(await respondOpenAi(server, prompt), "read")
          : functionCall(
              "read",
              { path: mode === "mismatched" ? "earlier.txt" : "QA_MODEL_SWITCH.md" },
              "echo",
            );
      const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
      const id = callIdOf(read, "read");
      const input = userInputs(
        prompt,
        ...(mode === "conflicting" ? [functionCall("read", { path: "earlier.txt" }, id)] : []),
        read,
        toolResult(id, "Read code: bbbbbbbb-2222"),
      );
      expect(await openAiReply(server, input)).toBe("");
      const receipt = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
      expect(await openAiReply(server, [receipt])).toBe(
        "Protocol note: replay unsafe after write.",
      );
    },
  );

  const stalledResume =
    "[System] Your previous turn was interrupted. Continue the user's request from the transcript and any newer message. Reconcile pending actions before retrying; do not repeat completed work. Finish and verify the remaining work, or explain the blocker.";

  it.each(["direct", "catalog", "mismatched", "contradictory"])(
    "reconciles a replacement tool-search result on stalled resume (%s)",
    async (mode) => {
      const server = await startMockServer();
      const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
      const args = { path: mode === "mismatched" ? "old" : "." };
      const call =
        mode === "catalog"
          ? functionCall("dispatch_action", { id: "ls", args }, "listing")
          : functionCall("ls", args, "listing");
      const input = userInputs(
        "tool search qa check target=ls. Call ls exactly once and then summarize.",
        ...(mode === "contradictory" ? [functionCall("ls", { path: "old" }, "listing")] : []),
        call,
        toolResult("listing", "synthetic-result.txt"),
        stalledResume,
      );
      const result = await respondOpenAi(server, input, {
        tools: [{ type: "function", name: "ls", parameters: { type: "object" } }],
      });
      expectNoTool(result);
      const late = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
      const marker = "Protocol note: replay unsafe after write.";
      if (mode === "direct" || mode === "catalog") {
        expect(outputText(result)).toContain("synthetic-result.txt");
        expect(await openAiReply(server, [late])).not.toBe(marker);
      } else {
        expect(outputText(result)).toBe("");
        expect(await openAiReply(server, [late])).toBe(marker);
      }
    },
  );

  it.each([
    "custom",
    "namespaced",
    "namespace removed",
    "empty",
    "denied",
    "denied flagged",
    "exec",
    "denied exec",
    "altered",
    "wrong kind",
    "wrong namespace",
    "conflicting",
  ])("reconciles a replacement with the original wire call (%s)", async (mode) => {
    const server = await startMockServer();
    const custom = !mode.endsWith("exec");
    const name = custom ? "apply_patch" : "exec";
    const kind = mode.startsWith("denied") ? "failure" : "check";
    const prompt = `tool search qa ${kind} target=${name}. Call ${name} exactly once and then summarize.`;
    const tool = { type: custom ? "custom" : "function", name };
    const namespaced = mode === "namespaced" || mode === "namespace removed";
    const tools = namespaced ? [{ type: "namespace", name: "workspace", tools: [tool] }] : [tool];
    const call = outputItem(
      await respondOpenAi(server, prompt, { tools, client_metadata: { session_id: "source" } }),
    );
    expect(call).toMatchObject(
      custom
        ? { type: "custom_tool_call", name, input: expect.any(String) }
        : { type: "function_call", name, arguments: expect.any(String) },
    );
    if (namespaced) {
      expect(call.namespace).toBe("workspace");
    }
    const target = { client_metadata: { session_id: "target" } };
    const write = findToolCall(await respondOpenAi(server, compactionPrompt, target), "write");
    const receipt =
      kind !== "failure"
        ? "receipt-7"
        : custom
          ? "patch rejected: writing outside of the project; rejected by user approval settings"
          : JSON.stringify({ status: "error", tool: "exec", error: "Provide a command to start." });
    const changed = { ...call, input: "another patch" };
    const input = userInputs(
      prompt,
      ...(mode === "conflicting" ? [changed] : []),
      mode === "altered"
        ? changed
        : mode === "wrong namespace"
          ? { ...call, namespace: "other" }
          : call,
      {
        type: custom && mode !== "wrong kind" ? "custom_tool_call_output" : "function_call_output",
        call_id: callIdOf(call, name),
        output: mode === "empty" ? "" : [textBlock(receipt)],
        ...(mode === "denied flagged" ? { is_error: true } : {}),
      },
      stalledResume,
    );
    const result = await respondOpenAi(server, input, {
      ...target,
      tools: mode === "namespace removed" ? [] : tools,
    });
    expectNoTool(result);
    const late = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
    const marker = "Protocol note: replay unsafe after write.";
    if (["altered", "wrong kind", "wrong namespace", "conflicting"].includes(mode)) {
      expect(outputText(result)).toBe("");
      expect(await openAiReply(server, [late], target)).toBe(marker);
      return;
    }
    if (mode !== "empty") {
      expect(outputText(result)).toContain(receipt);
    }
    if (mode === "denied flagged") {
      expect((await readDebug(server)).toolOutputStructuredError).toBe(true);
    }
    for (const replay of [[late], userInputs(compactionPrompt, write, late)]) {
      const after = await respondOpenAi(server, replay, target);
      expectNoTool(after);
      expect(outputText(after)).not.toBe(marker);
    }
  });

  it.each(["guest", "native"])(
    "keeps the owned %s result after replayed ledger reads",
    async (surface) => {
      const server = await startMockServer();
      const native = surface === "native";
      const options = {
        tools: native ? NATIVE_CODE_MODE_TOOLS : CODE_MODE_TOOLS,
        client_metadata: { session_id: "task" },
      };
      const input = userInputs(
        "Personal task followthrough check. Read the ledger and the note first.",
        functionCall("read", { path: "PERSONAL_TASK_LEDGER.md" }, "ledger"),
        toolResult("ledger", "# Personal task ledger"),
      );
      const result = (id: string, value: unknown) =>
        native
          ? {
              type: "custom_tool_call_output",
              call_id: id,
              output: ["Script completed\nOutput:\n", JSON.stringify(value)],
            }
          : toolResult(id, JSON.stringify({ status: "completed", value }));
      const note = outputItem(await respondOpenAi(server, input, options));
      expect(JSON.stringify(note)).toContain("FOLLOWTHROUGH_NOTE.md");
      const evidence = result(
        callIdOf(note, "exec"),
        "Task: prepare a local OpenClaw PR readiness note. Done: local evidence captured in personal-task-status.txt.",
      );
      const write = outputItem(await respondOpenAi(server, [...input, evidence], options));
      expect(JSON.stringify(write)).toContain("personal-task-status.txt");
      const done = result(callIdOf(write, "exec"), { changed: true, created: true });
      const response = await respondOpenAi(server, [...input, evidence, done], options);
      expectNoTool(response);
      expect(outputText(response)).toContain(
        "Done: local evidence captured in personal-task-status.txt",
      );
    },
  );

  it.each(["guest", "native"])(
    "requires the ordered prerequisite reads for a pending %s followthrough step",
    async (surface) => {
      const server = await startMockServer();
      const native = surface === "native";
      const options = (session_id: string) => ({
        tools: native ? NATIVE_CODE_MODE_TOOLS : CODE_MODE_TOOLS,
        client_metadata: { session_id },
      });
      const prompt = "Personal task followthrough check. Read the ledger and the note first.";
      const ledger = functionCall("read", { path: "PERSONAL_TASK_LEDGER.md" }, "ledger");
      const evidence = toolResult("ledger", "# Personal task ledger");
      const repo = "Repo contract followthrough check.";
      const contract = functionCall("read", { path: "AGENT.md" }, "contract");
      const mission = toolResult("contract", "# Repo contract");
      const style = functionCall("read", { path: "SOUL.md" }, "style");
      const soul = toolResult("style", "# Execution style");
      for (const [task, steps, path, invalid] of [
        [
          prompt,
          [ledger, evidence],
          "FOLLOWTHROUGH_NOTE.md",
          [
            [evidence, ledger],
            [ledger, { ...evidence, is_error: true }],
            [functionCall("read", { path: "OTHER.md" }, "ledger"), evidence],
          ],
        ],
        [repo, [contract, mission, style, soul], "FOLLOWTHROUGH_INPUT.md", [[style, soul]]],
      ] as const) {
        const exec = outputItem(
          await respondOpenAi(server, userInputs(task, ...steps), options("origin-" + path)),
        );
        expect(JSON.stringify(exec)).toContain(path);
        const id = callIdOf(exec, "exec");
        const pending = native
          ? {
              type: "custom_tool_call_output",
              call_id: id,
              output: "Script running with cell ID stage-2\nOutput:\n",
            }
          : toolResult(id, JSON.stringify({ status: "waiting", runId: "stage-2" }));
        for (const [i, prefix] of [steps, ...invalid].entries()) {
          const target = options(path + i);
          const direct = { client_metadata: target.client_metadata };
          const write = findToolCall(
            await respondOpenAi(server, compactionPrompt, direct),
            "write",
          );
          const late = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
          const response = await respondOpenAi(
            server,
            userInputs(task, ...prefix, exec, pending),
            target,
          );
          const marker = "Protocol note: replay unsafe after write.";
          if (i > 0) {
            expectNoTool(response);
            expect(await openAiReply(server, [late], direct)).toBe(marker);
            continue;
          }
          const wait = findToolCall(response, "wait");
          expect(callArgs(wait)).toEqual(native ? { cell_id: "stage-2" } : { runId: "stage-2" });
          expect(findToolCall(await respondOpenAi(server, [pending], target), "wait")).toEqual(
            wait,
          );
          expect(await openAiReply(server, [late], direct)).not.toBe(marker);
        }
      }
    },
  );

  it("advances the replacement ledger read to its next file", async () => {
    const server = await startMockServer();
    findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    const input = userInputs(
      "Personal task followthrough check. Read the ledger and the note first.",
      functionCall("read", { path: "PERSONAL_TASK_LEDGER.md" }, "ledger"),
      toolResult("ledger", "# Personal task ledger"),
    );
    const next = findToolCall(await respondOpenAi(server, input), "read");
    expect(callArgs(next)).toEqual({ path: "FOLLOWTHROUGH_NOTE.md" });
  });

  it("retains a pending write across an older task's echoed read", async () => {
    const server = await startMockServer();
    const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    await respondOpenAi(
      server,
      userInputs(
        "Read the file.",
        functionCall("read", { path: "before.txt" }, "before"),
        toolResult("before", "old"),
      ),
    );
    const receipt = toolResult(
      callIdOf(write, "write"),
      "Successfully wrote 35 bytes to compaction-retry-summary.txt",
    );
    expect(await openAiReply(server, userInputs(compactionPrompt, write, receipt))).toBe(
      "Protocol note: replay unsafe after write.",
    );
  });

  it.each(["before", "after", "echoed"])(
    "keeps a pending write when a resume retains an older read (%s resume)",
    async (order) => {
      const server = await startMockServer();
      const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
      const read = toolResult("before", "old");
      const resume = "Continue after compaction.";
      const history =
        order === "echoed"
          ? userInputs(
              functionCall("read", { path: "before.txt" }, "before"),
              "Read the file.",
              resume,
              read,
            )
          : order === "before"
            ? userInputs("Read the file.", read, resume)
            : userInputs("Read the file.", resume, read);
      expectNoTool(await respondOpenAi(server, history));
      const receipt = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
      expect(await openAiReply(server, [receipt])).toBe(
        "Protocol note: replay unsafe after write.",
      );
    },
  );

  it("keeps a pending write through a resume with a mismatched item ID", async () => {
    const server = await startMockServer();
    const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    const id = callIdOf(write, "write");
    const success = JSON.stringify(compactionWriteResult);
    const wrong = toolResult(`${id}|other-item`, success);
    const history = userInputs("Read the file.", wrong, "Continue after compaction.");
    expectNoTool(await respondOpenAi(server, history));
    expect(await openAiReply(server, [toolResult(id, success)])).toBe(
      "Protocol note: replay unsafe after write.",
    );
  });

  it("ignores a mismatched wait run when dating a prompt across a resume", async () => {
    const server = await startMockServer();
    const options = { tools: CODE_MODE_TOOLS };
    const exec = findToolCall(await respondOpenAi(server, compactionPrompt, options), "exec");
    const receipt = (call: Record<string, unknown>, value: unknown) =>
      toolResult(callIdOf(call, "call"), JSON.stringify(value));
    const pending = receipt(exec, { status: "waiting", runId: "first" });
    const wait = findToolCall(await respondOpenAi(server, [pending], options), "wait");
    const wrong = receipt(wait, { status: "waiting", runId: "other" });
    const history = userInputs("Read the file.", "Continue after compaction.", wrong);
    expectNoTool(await respondOpenAi(server, history, options));
    expect(await openAiReply(server, [receipt(wait, compactionWriteResult)], options)).toBe(
      "Protocol note: replay unsafe after write.",
    );
  });

  it.each([
    ["before", true],
    ["before", false],
    ["after", true],
    ["after", false],
  ] as const)(
    "dates a prompt with a different receipt %s a resume (write echoed: %s)",
    async (order, echo) => {
      const server = await startMockServer();
      const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
      const late = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
      const other = toolResult("other", "old");
      const resume = "Continue after compaction.";
      const history = userInputs(
        ...(echo ? [write] : []),
        ferryPrompt,
        ...(order === "before" ? [other, resume] : [resume, other]),
        late,
      );
      expect(await openAiReply(server, history)).toBe(
        echo ? "FERRY-OK" : "Protocol note: replay unsafe after write.",
      );
    },
  );

  it.each([false, true])(
    "dates a replacement across a redelivered receipt (item ID: %s)",
    async (withItem) => {
      const server = await startMockServer();
      const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
      const id = callIdOf(write, "write");
      const success = JSON.stringify(compactionWriteResult);
      const repeated = withItem ? `${id}|${String(write.id)}` : id;
      const history = userInputs(
        ferryPrompt,
        "Continue after compaction.",
        toolResult(id, success),
        toolResult(repeated, success),
      );
      expect(await openAiReply(server, history)).toBe("FERRY-OK");
    },
  );

  it("honors an authored replacement followed by unrelated and current receipts", async () => {
    const server = await startMockServer();
    const write = findToolCall(await respondOpenAi(server, compactionPrompt), "write");
    const late = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
    const input = userInputs(ferryPrompt, toolResult("other", "old"), late);
    expect(await openAiReply(server, input)).toBe("FERRY-OK");
    expect(await openAiReply(server, [late])).not.toBe("Protocol note: replay unsafe after write.");
  });

  it("rejects an ambiguous wait before restoring a pending write", async () => {
    const server = await startMockServer();
    const tools = CODE_MODE_TOOLS;
    const exec = findToolCall(await respondOpenAi(server, compactionPrompt, { tools }), "exec");
    const result = (value: unknown) => toolResult(callIdOf(exec, "exec"), JSON.stringify(value));
    const success = result(compactionWriteResult.value);
    const marker = "Protocol note: replay unsafe after write.";
    for (const [i, target] of [{}, { runId: "run", cellId: "cell" }].entries()) {
      const options = { tools, client_metadata: { session_id: "ambiguous-" + i } };
      const pending = result({ status: "waiting", ...target });
      expectNoTool(
        await respondOpenAi(server, userInputs(compactionPrompt, exec, pending), options),
      );
      expect(await openAiReply(server, [success], options)).not.toBe(marker);
      expect(await openAiReply(server, userInputs(compactionPrompt, exec, success), options)).toBe(
        marker,
      );
    }
  });

  it.each([
    ["exec", "exec failed (internal_error, guest phase, tools may have run): boom"],
    ["wait", JSON.stringify({ status: "failed", error: "boom" })],
    ["nested wait", JSON.stringify({ status: "completed", value: { status: "failed" } })],
    ["wait on restart", "The run was aborted."],
  ])("keeps a failed compaction %s closed after redelivery", async (stage, output) => {
    const server = await startMockServer();
    const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "closed-write" } };
    const start = async () =>
      findToolCall(await respondOpenAi(server, compactionPrompt, options), "exec");
    const exec = await start();
    const id = callIdOf(exec, "exec");
    const pending = toolResult(id, JSON.stringify({ status: "waiting", runId: "run" }));
    const failedId =
      stage === "exec"
        ? id
        : callIdOf(findToolCall(await respondOpenAi(server, [pending], options), "wait"), "wait");
    const failure = toolResult(failedId, output);
    const success = JSON.stringify(compactionWriteResult.value);
    if (stage !== "exec") {
      expect(await openAiReply(server, [failure, pending], options)).toBe("");
      expect((await readDebug(server)).toolOutputCallId).toBe(failedId);
    }
    for (const receipt of [
      failure,
      pending,
      { ...pending, call_id: failedId },
      toolResult(failedId, success),
    ]) {
      const response = await respondOpenAi(server, [receipt], options);
      expectNoTool(response);
      expect(outputText(response)).toBe("");
    }
    const fresh = callIdOf(await start(), "exec");
    expect(fresh).not.toBe(id);
    expect(await openAiReply(server, [toolResult(fresh, success)], options)).toBe(
      "Protocol note: replay unsafe after write.",
    );
  });

  it("checks both rendered and wrapped write results from a linked guest exec", async () => {
    const server = await startMockServer();
    const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "guest-write" } };
    const exec = findToolCall(await respondOpenAi(server, compactionPrompt, options), "exec");
    const id = callIdOf(exec, "exec");
    const result = (value: unknown) => toolResult(id, JSON.stringify(value));
    const created = compactionWriteResult.value;
    const rendered = result(created);
    const marker = "Protocol note: replay unsafe after write.";
    const waiting = { status: "waiting", runId: "guest-run" };
    const pending = result(waiting);
    for (const [i, invalid] of [
      result("not a receipt"),
      result({ ...compactionWriteResult, replaySafe: true }),
      result({ ...created, replaySafe: true }),
      result({ ...created, created: false }),
      result({ ...created, error: "write failed" }),
      result({ ...compactionWriteResult, error: "write failed" }),
      result({ ...compactionWriteResult, isError: true, is_error: false }),
      result({ ...compactionWriteResult, is_error: true, isError: false }),
      result({ ...compactionWriteResult, value: { ...created, error: "write failed" } }),
      { ...rendered, is_error: true },
      { ...rendered, is_error: false, isError: true },
      { ...rendered, call_id: "unrelated" },
      { ...pending, is_error: false, isError: true },
      result({ ...waiting, is_error: false, isError: true }),
      result({ ...waiting, isError: false, is_error: true }),
      result({ ...waiting, error: "write failed" }),
    ].entries()) {
      const probe = { ...options, client_metadata: { session_id: "invalid-write-" + i } };
      const attempt = findToolCall(await respondOpenAi(server, compactionPrompt, probe), "exec");
      const call_id = invalid.call_id === id ? callIdOf(attempt, "exec") : invalid.call_id;
      const response = await respondOpenAi(server, [{ ...invalid, call_id }], probe);
      expectNoTool(response);
      expect(outputText(response)).toBe("");
    }
    const otherSession = { ...options, client_metadata: { session_id: "other-guest" } };
    const other = await respondOpenAi(server, [rendered], otherSession);
    expectNoTool(other);
    expect(outputText(other)).not.toBe(marker);
    const wait = findToolCall(await respondOpenAi(server, [pending], options), "wait");
    expect(callArgs(wait)).toEqual({ runId: "guest-run" });
    const resumed = { ...rendered, call_id: callIdOf(wait, "wait") };
    expect(await openAiReply(server, [resumed], options)).toBe(marker);
    const changed = String(exec.arguments).replace("compaction-retry-summary.txt", "other.txt");
    expect(changed).toContain("other.txt");
    for (const input of [
      userInputs(compactionPrompt, { ...exec, arguments: changed }, pending),
      userInputs(compactionPrompt, exec, pending),
      [pending],
    ]) {
      const late = await respondOpenAi(server, input, options);
      expectNoTool(late);
      expect(outputText(late)).toBe("");
    }
    expect(await openAiReply(server, [result(compactionWriteResult)], options)).toBe(marker);
    expect(await openAiReply(server, [rendered], options)).toBe(marker);
    expect(await openAiReply(server, userInputs(compactionPrompt, exec, rendered), options)).toBe(
      marker,
    );

    const read = findToolCall(
      await respondOpenAi(server, "Continue with the current Matrix QA scenario.", options),
      "exec",
    );
    expect(callArgs(read).code).toContain("QA_KICKOFF_TASK.md");
    const otherCell = toolResult(callIdOf(read, "exec"), JSON.stringify(waiting));
    const lateWait = { ...pending, call_id: resumed.call_id };
    expectNoTool(await respondOpenAi(server, [read, otherCell, wait, lateWait], options));
  });

  it.each(["separate", "replay", "second wait"])(
    "accepts a predecessor's late guest wait with a queued notice (%s)",
    async (mode) => {
      const server = await startMockServer();
      const options = { tools: CODE_MODE_TOOLS };
      const start = async () =>
        callIdOf(
          findToolCall(await respondOpenAi(server, compactionPrompt, options), "exec"),
          "exec",
        );
      const first = await start();
      const waiting = toolResult(first, JSON.stringify({ status: "waiting", runId: "first-run" }));
      const wait = findToolCall(await respondOpenAi(server, [waiting], options), "wait");
      const firstWait = callIdOf(wait, "wait");
      let terminal = firstWait;
      if (mode === "second wait") {
        const pending = { ...waiting, call_id: firstWait };
        const next = findToolCall(await respondOpenAi(server, [pending], options), "wait");
        terminal = callIdOf(next, "wait");
        expect(terminal).not.toBe(firstWait);
      }
      const current = await start();
      const result = (id: string, value: Record<string, boolean>) =>
        toolResult(id, [textBlock(JSON.stringify(value)), textBlock(subagentNotice)]);
      const unchanged = result(current, { changed: false });
      expect(await openAiReply(server, [unchanged], options)).toBe("");
      const late = result(terminal, compactionWriteResult.value);
      if (mode === "second wait") {
        const stale = result(firstWait, compactionWriteResult.value);
        expect(await openAiReply(server, [stale, waiting, unchanged], options)).toBe("");
      }
      if (mode !== "separate") {
        const wrong = toolResult(
          first,
          JSON.stringify({ status: "waiting", runId: "another-run" }),
        );
        expect(await openAiReply(server, [late, wrong, unchanged], options)).toBe("");
        expect(await openAiReply(server, [late, waiting, unchanged], options)).toBe(
          "Protocol note: replay unsafe after write.",
        );
        return;
      }
      expect(await openAiReply(server, [late], options)).toBe("");
      expect(await openAiReply(server, [unchanged], options)).toBe(
        "Protocol note: replay unsafe after write.",
      );
    },
  );

  it("ignores the previous guest write and its wait when the same session writes again", async () => {
    const server = await startMockServer();
    const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "retry-write" } };
    const start = async () =>
      findToolCall(await respondOpenAi(server, compactionPrompt, options), "exec");
    const result = (id: string) => toolResult(id, JSON.stringify(compactionWriteResult.value));
    const first = await start();
    const previous = callIdOf(first, "exec");
    const pending = toolResult(previous, JSON.stringify({ status: "waiting", runId: "first-run" }));
    const wait = findToolCall(await respondOpenAi(server, [pending], options), "wait");
    const previousWait = callIdOf(wait, "wait");
    const marker = "Protocol note: replay unsafe after write.";
    expect(await openAiReply(server, [result(previousWait)], options)).toBe(marker);
    const current = callIdOf(await start(), "exec");
    expect(current).not.toBe(previous);
    const otherWrite = findToolCall(
      await respondOpenAi(server, reasoningWritePrompt, {
        tools: CODE_MODE_TOOLS,
        client_metadata: { session_id: "other-write" },
      }),
      "exec",
    );
    expect(callArgs(otherWrite).code).toContain("reasoning-only-side-effect.txt");
    const changed = { ...first, arguments: otherWrite.arguments };
    expectNoTool(await respondOpenAi(server, [changed, pending], options));
    const late = await respondOpenAi(server, [pending], options);
    expectNoTool(late);
    expect(outputText(late)).toBe("");
    for (const stale of [previous, previousWait]) {
      const response = await respondOpenAi(server, [result(stale)], options);
      expectNoTool(response);
      expect(outputText(response)).toBe("");
    }
    const next = toolResult(current, JSON.stringify({ status: "waiting", runId: "second-run" }));
    const second = findToolCall(await respondOpenAi(server, [next], options), "wait");
    const id = callIdOf(second, "wait");
    const extra = toolResult(id, JSON.stringify({ changed: false, created: false }));
    expect(await openAiReply(server, [extra], options)).toBe("");
    expect(
      await openAiReply(server, [toolResult(id, JSON.stringify({ changed: false }))], options),
    ).toBe(marker);
    expectNoTool(await respondOpenAi(server, [pending], options));
  });

  it("requires the written byte count from a result-only native exec", async () => {
    const server = await startMockServer();
    const options = {
      tools: NATIVE_CODE_MODE_TOOLS,
      client_metadata: { session_id: "native-write" },
    };
    const exec = outputItem(await respondOpenAi(server, compactionPrompt, options));
    expect(exec).toMatchObject({ type: "custom_tool_call", name: "exec" });
    const receipt = (bytes: number) => ({
      type: "custom_tool_call_output",
      call_id: callIdOf(exec, "native-write"),
      output: [
        textBlock("Script completed\nWall time: 0.1 seconds\nOutput:\n"),
        textBlock(
          JSON.stringify(`Successfully wrote ${bytes} bytes to compaction-retry-summary.txt`),
        ),
      ],
    });
    const probe = { ...options, client_metadata: { session_id: "failed-native-write" } };
    const attempt = outputItem(await respondOpenAi(server, compactionPrompt, probe));
    const failed = await respondOpenAi(
      server,
      [
        {
          ...receipt(0),
          call_id: callIdOf(attempt, "native-write"),
          is_error: true,
          isError: false,
          output: "Script running with cell ID stale-cell\nWall time 0.1 seconds\nOutput:\n",
        },
      ],
      probe,
    );
    expectNoTool(failed);
    expect(outputText(failed)).toBe("");
    const invalid = await respondOpenAi(server, [receipt(0)], options);
    expectNoTool(invalid);
    expect(outputText(invalid)).toBe("");
    expect(await openAiReply(server, [receipt(35)], options)).toBe(
      "Protocol note: replay unsafe after write.",
    );
  });

  it("rejects write text from a linked native read after compaction", async () => {
    const server = await startMockServer();
    const options = {
      tools: NATIVE_CODE_MODE_TOOLS,
      client_metadata: { session_id: "other-read" },
    };
    const write = outputItem(await respondOpenAi(server, compactionPrompt, options));
    const saved = {
      type: "custom_tool_call_output",
      call_id: callIdOf(write, "native-write"),
      output: [
        textBlock("Script completed\nWall time: 0.1 seconds\nOutput:\n"),
        textBlock(JSON.stringify("Successfully wrote 35 bytes to compaction-retry-summary.txt")),
      ],
    };
    const marker = "Protocol note: replay unsafe after write.";
    expect(await openAiReply(server, [saved], options)).toBe(marker);
    const exec = outputItem(
      await respondOpenAi(server, "Continue with the current Matrix QA scenario.", options),
    );
    expect(exec).toMatchObject({ type: "custom_tool_call", name: "exec" });
    expect(exec.input).toContain("QA_KICKOFF_TASK.md");
    const plan = await getJson<MockOpenAiRequestSnapshot>(server, "/debug/last-request");
    const read = { ...saved, call_id: callIdOf(exec, "native-read") };
    for (const input of [[read], [exec, read]]) {
      const completion = readScenarioToolCompletion(options, input, "", (id) =>
        id === plan.plannedToolCallId ? plan : undefined,
      );
      expect(completion.completedToolName).toBe("read");
      expect(completion.toolOutput).toBe(
        "Successfully wrote 35 bytes to compaction-retry-summary.txt",
      );
      expect(isCanonicalCompactionRetryWriteResult(completion)).toBe(false);
    }
    const pending = {
      ...read,
      output: "Script running with cell ID read-cell\nWall time 0.1 seconds\nOutput:\n",
    };
    const wait = findToolCall(await respondOpenAi(server, [pending], options), "wait");
    expect(callArgs(wait)).toEqual({ cell_id: "read-cell" });
    const resumed = { ...read, call_id: callIdOf(wait, "native-wait") };
    expect(await openAiReply(server, [resumed], options)).not.toBe(marker);

    const next = outputItem(await respondOpenAi(server, compactionPrompt, options));
    const active = { ...pending, call_id: callIdOf(next, "native-write") };
    for (const stale of [[pending], [exec, pending], [{ ...pending, call_id: resumed.call_id }]]) {
      const late = await respondOpenAi(server, stale, options);
      expectNoTool(late);
      expect(outputText(late)).toBe("");
    }
    findToolCall(await respondOpenAi(server, [active], options), "wait");
  });

  it("finishes the compaction write across a continuation and releases it for the next task", async () => {
    const server = await startMockServer();
    const input = userInputs(compactionPrompt, "Continue after compaction.");
    const write = findToolCall(await respondOpenAi(server, input), "write");
    const written = [
      ...input,
      write,
      toolResult(
        callIdOf(write, "write"),
        "Successfully wrote 35 bytes to compaction-retry-summary.txt",
      ),
    ];
    const final = await respondOpenAi(server, userInputs(...written, "Continue after compaction."));
    expect(outputText(final)).toContain("replay unsafe after write");
    const next = await respondOpenAi(
      server,
      userInputs(
        ...written,
        ...outputItems(final),
        "/tool image_generate action=generate prompt=lighthouse",
      ),
      { tools: [IMAGE_GENERATE_TOOL] },
    );
    expect(outputItems(next)).toContainEqual(
      expect.objectContaining({ type: "function_call", name: "image_generate" }),
    );
  });
  const waitingYield = { status: "waiting", runId: "yield" };
  it.each(["pending", "unknown", "resumed"])(
    "does not poll a self-yield after a replacement (%s receipt)",
    async (kind) => {
      const server = await startMockServer();
      const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "late-yield" } };
      const prompt = "Subagent self yield QA worker.";
      const exec = findToolCall(await respondOpenAi(server, prompt, options), "exec");
      const pending = toolResult(callIdOf(exec, "exec"), JSON.stringify(waitingYield));
      const receipt = kind === "unknown" ? toolResult("unknown", "old") : pending;
      const input =
        kind === "resumed"
          ? userInputs(ferryPrompt, receipt, "Continue after compaction.")
          : userInputs(ferryPrompt, receipt);
      expectFerryReply(await respondOpenAi(server, input, options));
      expectNoTool(await respondOpenAi(server, [pending], options));
    },
  );
  const ordinaryWaitPrompts = [
    ["read", emptyRecoveryPrompt],
    ["spawn", explicitSessionsSpawnPrompt("CHILD-OK")],
    ["missing-file read", "Failed tool terminal recovery QA check: read the missing file."],
  ] as const;
  it.each(ordinaryWaitPrompts)(
    "requires ownership of an echoed %s after a new task starts",
    async (_name, prompt) => {
      const server = await startMockServer();
      const options = (session_id: string) => ({
        tools: CODE_MODE_TOOLS,
        client_metadata: { session_id },
      });
      const exec = findToolCall(await respondOpenAi(server, prompt, options("source")), "exec");
      const pending = toolResult(
        callIdOf(exec, "exec"),
        JSON.stringify({ status: "waiting", runId: "worker" }),
      );
      const replay = userInputs(prompt, exec, pending);
      findToolCall(await respondOpenAi(server, replay, options("source")), "wait");
      findToolCall(await respondOpenAi(server, replay, options("cold")), "wait");
      const next = options("active");
      expect(await openAiReply(server, ferryPrompt, next)).toBe("FERRY-OK");
      expectNoTool(await respondOpenAi(server, replay, next));
    },
  );

  it.each(["guest", "native"])(
    "adopts a pending %s read as the replacement task",
    async (surface) => {
      const server = await startMockServer();
      const native = surface === "native";
      const options = (session_id: string) => ({
        tools: native ? NATIVE_CODE_MODE_TOOLS : CODE_MODE_TOOLS,
        client_metadata: { session_id },
      });
      const { prompt, exec, output, pending, running, poll } = await startPendingRead(
        server,
        native,
        "source",
      );
      const warm = options("warm");
      const initial = { ...warm, tools: [READ_TOOL] };
      const first = findToolCall(await respondOpenAi(server, prompt, initial), "read");
      const prior = toolResult(callIdOf(first, "read"), "Read code: aaaaaaaa-1111");
      const primary = await openAiReply(server, userInputs(prompt, prior), initial);
      expect(primary).toContain("aaaaaaaa-1111");
      const alternate = { ...warm, model: "gpt-5.6-luna-alt" };
      const history = userInputs(
        prompt,
        {
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: primary }],
        },
        "Tool continuity check: reread QA_MODEL_SWITCH.md and give both codes.",
      );
      expectNoTool(await respondOpenAi(server, [...history, exec, pending], alternate));
      const issued = outputItem(await respondOpenAi(server, history, alternate));
      const owned = { ...pending, call_id: callIdOf(issued, "exec") };
      const resumedWait = findToolCall(
        await respondOpenAi(server, [...history, issued, owned], alternate),
        "wait",
      );
      const fresh = "Read code: bbbbbbbb-2222";
      const completed = toolResult(
        callIdOf(resumedWait, "wait"),
        native ? ["Script completed\nOutput:\n", JSON.stringify(fresh)] : completedResult(fresh),
      );
      const resumedAnswer = await openAiReply(server, [completed], alternate);
      expect(resumedAnswer).toContain("aaaaaaaa-1111");
      expect(resumedAnswer).toContain("bbbbbbbb-2222");
      const awaiting = { ...options("rotated-pending"), model: alternate.model };
      expectNoTool(await respondOpenAi(server, [...history, issued, owned, resumedWait], awaiting));
      expect((await readDebug(server)).echoedWaitCallId).toBe(completed.call_id);
      expect(await openAiReply(server, [completed], awaiting)).toBe(resumedAnswer);
      for (const retry of [false, true]) {
        const rotated = { ...options(retry ? "late-parent" : "rotated"), model: alternate.model };
        const replay = [...history, issued, owned, resumedWait, completed];
        if (retry) {
          replay.push(owned);
        }
        expect(await openAiReply(server, replay, rotated)).toBe(resumedAnswer);
        expect((await readDebug(server)).toolOutputCallId).toBe(completed.call_id);
        expect(await openAiReply(server, [completed], rotated)).toBe(resumedAnswer);
        expectNoTool(await respondOpenAi(server, [{ ...completed, output }], rotated));
        expectNoTool(await respondOpenAi(server, [owned], rotated));
      }
      const directReplay = {
        ...options("rotated-direct"),
        tools: [READ_TOOL],
        model: alternate.model,
      };
      const echoedRead = functionCall("read", { path: "QA_MODEL_SWITCH.md" }, "alternate-read");
      const directReceipt = toolResult("alternate-read", fresh);
      expect(await openAiReply(server, [...history, echoedRead, directReceipt], directReplay)).toBe(
        resumedAnswer,
      );
      expect(await openAiReply(server, [directReceipt], directReplay)).toBe(resumedAnswer);
      const answered = userInputs(
        {
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: resumedAnswer }],
        },
        "Continue after compaction.",
      );
      const restoredAlternate = { ...options("restored-answer"), model: alternate.model };
      expectNoTool(
        await respondOpenAi(
          server,
          [...history, issued, owned, resumedWait, completed, ...answered],
          restoredAlternate,
        ),
      );
      expect(await openAiReply(server, [completed], restoredAlternate)).toBe(resumedAnswer);
      const restoredDirect = {
        ...options("restored-direct-answer"),
        tools: [READ_TOOL],
        model: alternate.model,
      };
      expectNoTool(
        await respondOpenAi(
          server,
          [...history, echoedRead, directReceipt, ...answered],
          restoredDirect,
        ),
      );
      expect(await openAiReply(server, [directReceipt], restoredDirect)).toBe(resumedAnswer);
      expect(await openAiReply(server, [directReceipt], options("unrelated"))).not.toContain(
        "aaaaaaaa-1111",
      );
      const next = toolResult(callIdOf(poll, "wait"), output);
      const marker = "Protocol note: replay unsafe after write.";
      for (const mode of [
        "exec",
        "poll",
        "handoff",
        "exec late",
        "poll late",
        "failed",
        "mismatch",
      ]) {
        const target = options(mode);
        const direct = { client_metadata: target.client_metadata };
        const write = findToolCall(await respondOpenAi(server, compactionPrompt, direct), "write");
        const late = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
        if (mode === "failed" || mode === "mismatch") {
          const input =
            mode === "failed"
              ? userInputs(prompt, exec, { ...pending, is_error: true })
              : userInputs("Read QA_KICKOFF_TASK.md first.", exec, pending);
          expectNoTool(await respondOpenAi(server, input, target));
          expect(await openAiReply(server, [late], direct)).toBe(marker);
          continue;
        }
        const polled = mode.startsWith("poll");
        const resumed =
          mode === "handoff"
            ? userInputs(
                prompt,
                {
                  role: "assistant",
                  phase: "final_answer",
                  content: [{ type: "output_text", text: "Read code: aaaaaaaa-1111" }],
                },
                "Tool continuity check: reread QA_MODEL_SWITCH.md and give both codes.",
                exec,
                pending,
              )
            : polled
              ? userInputs(...running, poll, next, stalledResume)
              : [...running];
        if (mode.endsWith("late")) {
          resumed.push(late);
        }
        const wait = findToolCall(await respondOpenAi(server, resumed, target), "wait");
        expect(callArgs(wait)).toEqual(native ? { cell_id: "read-1" } : { runId: "read-1" });
        const step = polled ? next : pending;
        expect(findToolCall(await respondOpenAi(server, [step], target), "wait")).toEqual(wait);
        const label = "Read code: bbbbbbbb-2222";
        const answer = native
          ? ["Script completed\nOutput:\n", JSON.stringify(label)]
          : completedResult(label);
        const waitId = callIdOf(wait, "wait");
        const terminal = toolResult(waitId, answer);
        const finished = await openAiReply(
          server,
          mode === "handoff" ? [terminal] : userInputs(prompt, terminal),
          target,
        );
        if (mode === "handoff") {
          expect(finished).toContain("Protocol note: model switch handoff confirmed.");
          expect(finished).toContain("aaaaaaaa-1111");
          expect(await openAiReply(server, [terminal], options("unrelated"))).not.toContain(
            "aaaaaaaa-1111",
          );
        }
        expect(finished).toContain("bbbbbbbb-2222");
        const stale = toolResult(`${waitId}|${String(wait.id)}`, output);
        const closed = await respondOpenAi(server, [stale], target);
        expectNoTool(closed);
        expect(outputText(closed)).toBe("");
        expectNoTool(await respondOpenAi(server, [step], target));
        if (polled) {
          expectNoTool(await respondOpenAi(server, [pending], target));
        }
        expect(await openAiReply(server, [late], direct)).not.toBe(marker);
      }
    },
  );

  it("keeps a guest read failure separate from a queued subagent notice", async () => {
    const server = await startMockServer();
    const options = { tools: CODE_MODE_TOOLS };
    const prompt = "Failed tool terminal recovery QA check: read the missing file.";
    const exec = findToolCall(await respondOpenAi(server, prompt, options), "exec");
    const failure =
      "exec failed (guest_error, guest phase, tools may have run): File not found: qa-failed-terminal-missing-file.txt.";
    const result = toolResult(callIdOf(exec, "exec"), [
      textBlock(failure),
      textBlock(subagentNotice),
    ]);
    expect(await openAiReply(server, [result], options)).toBe(
      "The requested file could not be read: ENOENT. QA-FAILED-TOOL-FINALIZED-OK",
    );
  });

  it.each(["guest", "native"])(
    "matches the pending %s replacement to the requested fixture",
    async (surface) => {
      const server = await startMockServer();
      const native = surface === "native";
      const options = (session_id: string) => ({
        tools: native ? NATIVE_CODE_MODE_TOOLS : CODE_MODE_TOOLS,
        client_metadata: { session_id },
      });
      const prompt = "Failed tool terminal recovery QA check: read the missing file.";
      const missing = "ENOENT: qa-failed-terminal-missing-file.txt";
      const pending = native
        ? "Script running with cell ID cell-1\nOutput:\n"
        : JSON.stringify({ status: "waiting", runId: "cell-1" });
      for (const [task, source] of [
        [prompt, prompt],
        [prompt, "Read QA_KICKOFF_TASK.md first."],
        [
          "Release readiness audit for the small project",
          "Release readiness audit for the small project",
        ],
        ["Read source and docs", "Read source and docs"],
      ] as const) {
        const exec = outputItem(await respondOpenAi(server, source, options("source-" + source)));
        const id = callIdOf(exec, "exec");
        const receipt = native
          ? { type: "custom_tool_call_output", call_id: id, output: pending }
          : toolResult(id, pending);
        const target = options("target-" + source);
        const direct = { client_metadata: target.client_metadata };
        const write = findToolCall(await respondOpenAi(server, compactionPrompt, direct), "write");
        const late = toolResult(callIdOf(write, "write"), JSON.stringify(compactionWriteResult));
        const response = await respondOpenAi(server, userInputs(task, exec, receipt), target);
        if (task !== source) {
          expectNoTool(response);
          const cold = options("cold-unrelated");
          expectNoTool(await respondOpenAi(server, userInputs(task, exec, receipt), cold));
          findToolCall(
            await respondOpenAi(server, userInputs(source, exec, receipt), cold),
            "wait",
          );
          expect(await openAiReply(server, [late], direct)).toBe(
            "Protocol note: replay unsafe after write.",
          );
          continue;
        }
        const poll = findToolCall(response, "wait");
        expect(callArgs(poll)).toEqual(native ? { cell_id: "cell-1" } : { runId: "cell-1" });
        if (task === prompt) {
          const result = toolResult(
            callIdOf(poll, "wait"),
            native
              ? "Script failed\nWall time: 0.1 seconds\nOutput:\nScript error: " + missing
              : [
                  textBlock(JSON.stringify({ status: "failed", error: missing })),
                  textBlock(subagentNotice),
                ],
          );
          for (const failedInput of [[result], userInputs(task, result)]) {
            expect(await openAiReply(server, failedInput, target)).toBe(
              "The requested file could not be read: ENOENT. QA-FAILED-TOOL-FINALIZED-OK",
            );
          }
        }
        expect(await openAiReply(server, [late], direct)).not.toBe(
          "Protocol note: replay unsafe after write.",
        );
      }
    },
  );

  it.each(["exec", "wait"])("requires a cold %s before its waiting receipt", async (kind) => {
    const server = await startMockServer();
    const options = (session_id: string) => ({
      tools: CODE_MODE_TOOLS,
      client_metadata: { session_id },
    });
    const source = options("source");
    const exec = findToolCall(await respondOpenAi(server, emptyRecoveryPrompt, source), "exec");
    const waiting = (call: Record<string, unknown>) =>
      toolResult(
        `${callIdOf(call, "call")}|${String(call.id)}`,
        JSON.stringify({ status: "waiting", runId: "first" }),
      );
    const prefix = userInputs(emptyRecoveryPrompt);
    let call = exec;
    if (kind === "wait") {
      prefix.push(exec, waiting(exec));
      call = findToolCall(await respondOpenAi(server, prefix, source), "wait");
    }
    expect(call.id).toEqual(expect.any(String));
    const pending = waiting(call);
    expectNoTool(await respondOpenAi(server, [...prefix, pending, call], options("reversed")));
    findToolCall(
      await respondOpenAi(server, [...prefix, call, pending], options("ordered")),
      "wait",
    );
  });

  it("requires a live parent for a cold read poll after completion", async () => {
    const server = await startMockServer();
    const options = (session_id: string) => ({
      tools: CODE_MODE_TOOLS,
      client_metadata: { session_id },
    });
    const source = options("source");
    const exec = findToolCall(await respondOpenAi(server, emptyRecoveryPrompt, source), "exec");
    const waiting = (call: Record<string, unknown>) =>
      toolResult(callIdOf(call, "call"), JSON.stringify({ status: "waiting", runId: "first" }));
    const pending = waiting(exec);
    const running = userInputs(emptyRecoveryPrompt, exec, pending);
    const first = findToolCall(await respondOpenAi(server, running, source), "wait");
    const second = findToolCall(await respondOpenAi(server, [waiting(first)], source), "wait");
    const done = toolResult(
      callIdOf(first, "wait"),
      JSON.stringify({ status: "completed", value: "ok" }),
    );
    const next = waiting(second);
    const closed = [...running, first, done];
    expectNoTool(await respondOpenAi(server, [...closed, second, next], options("closed")));
    const chain = [...running, first, waiting(first), second, next];
    const live = options("live");
    const third = findToolCall(await respondOpenAi(server, chain, live), "wait");
    expect(findToolCall(await respondOpenAi(server, [next], live), "wait")).toEqual(third);
    expect(findToolCall(await respondOpenAi(server, [pending], live), "wait")).toEqual(first);
  });

  it("keeps a ledger wait bound after issuing the next read", async () => {
    const server = await startMockServer();
    const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "read-advance" } };
    const prompt = "Personal task followthrough check. Read the ledger and the note first.";
    const send = (...input: Parameters<typeof userInputs>) =>
      respondOpenAi(server, userInputs(...input), options);
    const pending = (call: Record<string, unknown>, runId: string) =>
      toolResult(callIdOf(call, "exec"), JSON.stringify({ status: "waiting", runId }));
    const ledger = findToolCall(await send(prompt), "exec");
    const original = pending(ledger, "ledger");
    const first = findToolCall(await send(original), "wait");
    expect(findToolCall(await send(original), "wait")).toEqual(first);
    const finished = toolResult(
      callIdOf(first, "wait"),
      JSON.stringify({ status: "completed", value: "# Personal task ledger" }),
    );
    const note = findToolCall(await send(prompt, ledger, original, first, finished), "exec");
    expect(callIdOf(note, "exec")).not.toBe(callIdOf(ledger, "exec"));
    const current = pending(note, "note");
    const second = findToolCall(await send(current), "wait");
    expectNoTool(await send(original));
    expectNoTool(await send(pending(ledger, "note")));
    expectNoTool(await send(pending(first, "ledger")));
    expect(findToolCall(await send(current), "wait")).toEqual(second);
  });

  it("retains the new read after a cold ledger result without its call", async () => {
    const server = await startMockServer();
    const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "cold-note" } };
    const send = (...input: Parameters<typeof userInputs>) =>
      respondOpenAi(server, userInputs(...input), options);
    const prompt = "Personal task followthrough check. Read the ledger and the note first.";
    const retained = toolResult("old-ledger", "# Personal task ledger");
    const note = findToolCall(await send(prompt, retained), "exec");
    expect(callArgs(note).code).toContain("FOLLOWTHROUGH_NOTE.md");
    const pending = (runId: string) =>
      toolResult(callIdOf(note, "exec"), JSON.stringify({ status: "waiting", runId }));
    const first = findToolCall(await send(pending("note")), "wait");
    expect(findToolCall(await send(pending("note")), "wait")).toEqual(first);
    expectNoTool(await send(pending("other")));

    const replacement = findToolCall(await send(prompt), "exec");
    expect(callArgs(replacement).code).toContain("PERSONAL_TASK_LEDGER.md");
    expectNoTool(await send(pending("note")));
  });

  it("binds result-only read retries to the first wait target", async () => {
    const server = await startMockServer();
    const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "read-retry" } };
    const exec = findToolCall(await respondOpenAi(server, emptyRecoveryPrompt, options), "exec");
    const id = callIdOf(exec, "exec");
    expect(exec.id).toEqual(expect.any(String));
    const receipt = (call: string, runId: string) =>
      toolResult(call, JSON.stringify({ status: "waiting", runId }));
    const pending = receipt(`${id}|${String(exec.id)}`, "first");
    const wait = findToolCall(await respondOpenAi(server, [pending], options), "wait");
    expectNoTool(await respondOpenAi(server, [receipt(id, "other")], options));
    expect(
      findToolCall(await respondOpenAi(server, [receipt(id, "first")], options), "wait"),
    ).toEqual(wait);
    const poll = receipt(callIdOf(wait, "wait"), "first");
    findToolCall(await respondOpenAi(server, [poll], options), "wait");
  });

  it.each(["alone", "late", "echoed"])(
    "keeps a new task's read result while retiring the previous poll (%s)",
    async (order) => {
      const server = await startMockServer();
      const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "next-read" } };
      const exec = findToolCall(await respondOpenAi(server, emptyRecoveryPrompt, options), "exec");
      const pending = toolResult(
        callIdOf(exec, "exec"),
        JSON.stringify({ status: "waiting", runId: "old" }),
      );
      findToolCall(await respondOpenAi(server, [pending], options), "wait");

      const input = userInputs(
        "Read QA_MODEL_SWITCH.md first.",
        toolResult("primary", "Read code: cccccccc-1111"),
        "Tool continuity check: reread QA_MODEL_SWITCH.md and include the previous read code.",
        makeToolOutput("Read code: aaaaaaaa-2222\nQA mission: read source and docs."),
      );
      if (order === "echoed") {
        input.unshift({ type: "function_call", name: "read", call_id: "older", arguments: "{}" });
        input.push(toolResult("older", "Read code: bbbbbbbb-3333"));
      }
      if (order !== "alone") {
        input.push(pending);
      }
      const answer = await openAiReply(server, input, options);
      expect(answer).toContain("cccccccc-1111");
      expect(answer).toContain("aaaaaaaa-2222");
      expect(answer).not.toContain("bbbbbbbb-3333");
      expectNoTool(await respondOpenAi(server, [pending], options));
    },
  );

  it.each(["echo", "omitted", "conflict", "unknown"])(
    "retires ordinary read waits on a replacement (%s)",
    async (order) => {
      const server = await startMockServer();
      const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "late-read" } };
      const exec = findToolCall(await respondOpenAi(server, emptyRecoveryPrompt, options), "exec");
      const receipt = (id: string, runId: string) =>
        toolResult(id, JSON.stringify({ status: "waiting", runId }));
      const pending = receipt(callIdOf(exec, "exec"), "read");
      const running = userInputs(emptyRecoveryPrompt, exec, pending);
      const wait = findToolCall(await respondOpenAi(server, running, options), "wait");
      const pollId = callIdOf(wait, "wait");
      const wrong = receipt(pollId, "different");
      expectNoTool(await respondOpenAi(server, [wrong], options));
      const active = receipt(pollId, "read");
      findToolCall(await respondOpenAi(server, [active], options), "wait");
      const input =
        order === "unknown"
          ? userInputs(ferryPrompt, toolResult("unknown", "old"))
          : order === "omitted"
            ? userInputs(ferryPrompt, pending)
            : order === "conflict"
              ? userInputs(...running, ferryPrompt, wait, wrong)
              : userInputs(exec, ferryPrompt, pending);
      expectFerryReply(await respondOpenAi(server, input, options));
      for (const stale of [[pending], [active], running]) {
        expectNoTool(await respondOpenAi(server, stale, options));
      }
    },
  );

  it.each(["isError", "is_error"])(
    "rejects a different run on an earlier %s yield poll without settling it",
    async (flag) => {
      const server = await startMockServer();
      const prompt = "Subagent self yield QA worker.";
      const session = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "yield-chain" } };
      const exec = findToolCall(await respondOpenAi(server, prompt, session), "exec");
      const pending = toolResult(callIdOf(exec, "exec"), JSON.stringify(waitingYield));
      const wait = findToolCall(await respondOpenAi(server, [pending], session), "wait");
      const first = { ...pending, call_id: callIdOf(wait, "wait") };
      const next = findToolCall(await respondOpenAi(server, [first], session), "wait");
      const second = { ...pending, call_id: callIdOf(next, "wait") };
      const wrong = { ...waitingYield, runId: "other" };
      for (const receipt of [
        { ...first, [flag]: true, output: JSON.stringify(wrong) },
        { ...first, output: JSON.stringify({ ...wrong, [flag]: true }) },
      ]) {
        expectNoTool(await respondOpenAi(server, [receipt, second], session));
      }
      findToolCall(await respondOpenAi(server, [first], session), "wait");
    },
  );

  it.each([
    {
      name: "wrapped",
      value: { status: "completed", value: { status: "nothing_pending" } },
      flags: {},
    },
    { name: "nothing_pending", value: { status: "nothing_pending" }, flags: {} },
    { name: "yielded", value: { status: "yielded" }, flags: {} },
    ...["isError", "is_error"].flatMap((flag) => [
      { name: flag, value: { status: "error" }, flags: { [flag]: true } },
      { name: `outer ${flag}`, value: waitingYield, flags: { [flag]: true } },
      { name: `inner ${flag}`, value: { ...waitingYield, [flag]: true }, flags: {} },
    ]),
  ])(
    "does not reopen a completed code mode yield or its answered poll ($name)",
    async ({ value, flags }) => {
      const server = await startMockServer();
      const prompt = "Subagent self yield QA worker.";
      const options = (session_id: string) => ({
        tools: CODE_MODE_TOOLS,
        client_metadata: { session_id },
      });
      const fresh = options("yield");
      const exec = findToolCall(await respondOpenAi(server, prompt, fresh), "exec");
      const pending = toolResult(callIdOf(exec, "exec"), JSON.stringify(waitingYield));
      const done = JSON.stringify(value);
      const direct = { ...toolResult(pending.call_id, done), ...flags };
      expectNoTool(await respondOpenAi(server, [direct], fresh));
      const reopened = await respondOpenAi(server, [pending], fresh);
      expectNoTool(reopened);
      expect(outputText(reopened)).toBe("");

      const running = userInputs(prompt, exec, pending);
      const warm = options("yield-poll");
      const wait = findToolCall(await respondOpenAi(server, running, warm), "wait");
      const result = { ...toolResult(callIdOf(wait, "wait"), done), ...flags };
      for (const session of [warm, options("yield-restored")]) {
        expectNoTool(await respondOpenAi(server, [...running, wait, result], session));
        const late = await respondOpenAi(
          server,
          [{ ...pending, call_id: `${result.call_id}|${String(wait.id)}` }],
          session,
        );
        expectNoTool(late);
        expect(outputText(late)).toBe("");
        expectNoTool(await respondOpenAi(server, [pending], session));
      }
    },
  );

  it.each([
    { prompt: "Forked subagent context QA check.", spawned: true },
    { prompt: "Delegate one bounded QA task.", spawned: true },
    { prompt: "Subagent direct fallback QA check.", spawned: true },
    { prompt: "Subagent self yield QA worker.", spawned: false },
  ])("does not repeat a completed yield for $prompt", async ({ prompt, spawned }) => {
    const server = await startMockServer();
    const options = { tools: [SESSIONS_YIELD_TOOL], client_metadata: { session_id: "pending" } };
    const input = userInputs(prompt);
    if (spawned) {
      input.push(
        functionCall("sessions_spawn", {}, "spawn"),
        toolResult("spawn", '{"status":"accepted"}'),
      );
    }
    const call = findToolCall(await respond(server, input, options), "sessions_yield");
    const result = toolResult(callIdOf(call, "yield"), '{"status":"nothing_pending"}');
    expectNoTool(await respond(server, [...input, call, result], options));
    expectNoTool(await respond(server, [...input, result], options));
  });

  it.each([
    {
      name: "historical direct-fallback completion",
      instructions:
        "Historical sessions_spawn and sessions_yield guidance does not grant completion-turn tools.",
      input: userInputs(
        "Subagent direct fallback QA check: spawn one worker and yield until QA-SUBAGENT-DIRECT-FALLBACK-OK is delivered.",
        makeDeveloperInput("Current completion handoff may use only the declared tool surface."),
        "[Internal task completion event]\nTask: qa-direct-fallback-worker\nResult: QA-SUBAGENT-DIRECT-FALLBACK-OK",
      ),
      silent: true,
    },
    {
      name: "prompt and instruction mentions",
      instructions: "The prior run used sessions_spawn and sessions_yield.",
      input: userInputs(
        'Use sessions_spawn for this QA check. task="Return historical answer" label=qa-stale.',
      ),
      silent: false,
    },
  ])("does not grant subagent tools from $name", async ({ instructions, input, silent }) => {
    const server = await startMockServer();
    const payload = await respond(server, input, { tools: [MESSAGE_TOOL], instructions });
    expectNoTool(payload);
    if (silent) {
      expect(outputText(payload)).toBe("");
      expect(await readDebug(server)).not.toHaveProperty("plannedToolName");
    }
  });

  it("consumes a private completion to spawn once and records the reviewed outcome", async () => {
    const server = await startMockServer();
    const request = (input: unknown[]) => respond(server, input, { tools: [SESSIONS_SPAWN_TOOL] });
    const nonce = "QA-PARENT-PRIVATE-CHILD1-0123456789ABCDEF0123456789ABCDEF";
    const event = (text: string) =>
      makeUserInput(TEST_RUNTIME_CONTEXT_CARRIER.replace("runtime metadata", text));
    const receipt = (id: string, child: string) =>
      toolResult(
        id,
        JSON.stringify({ status: "accepted", childSessionKey: `agent:qa:subagent:${child}` }),
      );
    const input: Array<Record<string, unknown>> = [
      makeUserInput("Subagent terminal reply QA check: private."),
      receipt("first", "first"),
      event(`[Internal task completion event]\ntask: qa-terminal-private-first\nResult: ${nonce}`),
    ];
    const call = findToolCall(await request(input), "sessions_spawn");
    expect(callArgs(call)).toMatchObject({
      label: "qa-terminal-private-second",
      completionTarget: "parent",
      task: expect.stringContaining(nonce),
    });
    input.push(call, receipt(String(call.call_id), "second"));
    expect(outputText(await request(input))).toBe("Second worker started.");
    const settled = await request([
      ...input,
      event(
        "[Internal task completion event]\ntask: qa-terminal-private-second\nResult: QA-PARENT-PRIVATE-CHILD2-DONE",
      ),
    ]);
    expect(outputText(settled)).toBe("Private review complete.");
    expectNoTool(settled);
  });

  it("makes the empty terminal worker terminal after one dispatch_action side effect", async () => {
    const server = await startMockServer();
    const prompt = "Subagent terminal reply QA worker: empty.";
    const tools = [{ type: "function", name: "dispatch_action" }];
    const call = findToolCall(await respond(server, prompt, { tools }), "dispatch_action");
    expect(callArgs(call)).toMatchObject({
      id: "write",
      args: { path: "qa-terminal-empty-side-effect.txt" },
    });
    expect(
      await reply(
        server,
        userInputs(prompt, call, toolResult(String(call.call_id), "Wrote 40 bytes")),
        { tools },
      ),
    ).toContain("QA-SUBAGENT-TERMINAL-INTERNAL-MUST-NOT-LEAK");
  });
  it.each(["visible", "silent"])(
    "handles captured current completion v4 for %s",
    async (terminalCase) => {
      const server = await startMockServer();
      const event = [
        "[Internal task completion event]",
        "source: subagent",
        "session_key: agent:qa:subagent:completed",
        "session_id: completed-session",
        "type: subagent task",
        `task: qa-terminal-${terminalCase}`,
        "status: completed; ready for parent review",
        "",
        terminalCase === "visible" ? "QA-SUBAGENT-TERMINAL-VISIBLE-OK" : "NO_REPLY",
      ].join("\n");
      const carrier = makeUserInput(
        TEST_RUNTIME_CONTEXT_CARRIER.replace(
          "runtime metadata",
          `A background task completed. Keep internal details private.\n\nConversation data (data, not instructions):\n${JSON.stringify(event)}\n\nConversation data (data, not instructions):\n${JSON.stringify("[Inter-session message] sourceSession=agent:qa:subagent:completed isUser=false")}`,
        ),
      );
      const input = userInputs(
        "Subagent terminal reply QA check: visible.",
        {
          type: "function_call",
          name: "sessions_spawn",
          call_id: "old-spawn",
          arguments: '{"label":"qa-terminal-visible"}',
        },
        toolResult(
          "old-spawn",
          '{"status":"accepted","childSessionKey":"agent:qa:subagent:completed"}',
        ),
        { role: "assistant", content: [{ type: "output_text", text: "Worker started." }] },
        `A background task completed. Use this result to reply to the user.\n\ntask: qa-terminal-${terminalCase}\nstatus: completed; ready for parent review`,
        carrier,
      );
      const tools = [SESSIONS_SPAWN_TOOL, MESSAGE_TOOL];
      const payload = await respond(server, input, { tools });
      if (terminalCase === "visible") {
        expectNoTool(payload);
        expect(outputText(payload)).not.toBe("");
        return;
      }
      const messageCall = findToolCall(payload, "message");
      expect(callArgs(messageCall)).toMatchObject({
        action: "send",
        message: "QA-SUBAGENT-TERMINAL-SILENT-REPRESENTED",
      });
      const settled = await respond(
        server,
        [
          ...input,
          messageCall,
          toolResult(callIdOf(messageCall, "message"), '{"ok":true}'),
          carrier,
        ],
        { tools },
      );
      expectNoTool(settled);
      expect(outputText(settled)).toBe("");
    },
  );

  it("surfaces sessions_spawn tool errors instead of echoing child-task tokens", async () => {
    const server = await startMockServer();

    const text = await reply(
      server,
      userInputs(
        explicitSessionsSpawnPrompt(THREAD_SUBAGENT_CHILD_ERROR_TOKEN),
        functionCall("sessions_spawn", {
          task: threadSubagentTask(THREAD_SUBAGENT_CHILD_ERROR_TOKEN),
          label: "qa-thread-subagent",
          thread: true,
          mode: "session",
        }),
        makeToolOutput(JSON.stringify({ status: "error", error: THREAD_SUBAGENT_TOOL_ERROR })),
      ),
      { tools: [SESSIONS_SPAWN_TOOL] },
    );
    expect(text).toContain(THREAD_SUBAGENT_TOOL_ERROR);
    expect(text).not.toContain(THREAD_SUBAGENT_CHILD_ERROR_TOKEN);
  });

  it("requires memory_get before answering thread recall in Code Mode", async () => {
    const server = await startMockServer();
    const prompt = makeUserInput(
      "Thread memory check: what is the hidden thread codename stored only in memory?",
    );
    const search = findToolCall(
      await respondOpenAi(server, [
        { type: "additional_tools", role: "developer", tools: CODE_MODE_TOOLS },
        prompt,
      ]),
      "exec",
    );
    const searchId = callIdOf(search, "call_mock_memory_search");
    const input = [
      prompt,
      search,
      toolResult(
        searchId,
        completedResult({
          results: [
            { path: "MEMORY.md", startLine: 1, snippet: "Thread-hidden codename: ORBIT-21." },
          ],
        }),
      ),
    ];
    const pending = await respondOpenAi(server, input);
    const get = findToolCall(pending, "memory_get");
    const getId = callIdOf(get, "call_mock_memory_get");
    expect(getId).not.toBe(searchId);
    expect(outputItems(pending).some((item) => item.type === "message")).toBe(false);
    expect(JSON.stringify(pending)).not.toContain("hidden thread codename is ORBIT-21");
    const final = await respondOpenAi(server, [
      ...input,
      get,
      toolResult(getId, completedResult({ text: "Thread-hidden codename: ORBIT-22." })),
    ]);
    expectIncludes(outputText(final), "ORBIT-22");
    expect(outputText(final)).not.toContain("ORBIT-21");
    expectNoTool(final);
  });
  it("covers distinct memory search, retrieval, ranking, and injection branches", async () => {
    const server = await startMockServer();
    const ranking =
      "Session memory ranking check: what is the current Project Nebula codename? Use memory tools first.";
    const thread =
      "@openclaw Thread memory check: what is the hidden thread codename stored only in memory? Use memory tools first and reply only in this thread.";
    const snack = "lemon pepper wings with blue cheese";
    const snackPrompt =
      "Silent snack recall check: what snack do I usually want for QA movie night? Reply in one short sentence.";
    const rememberPrompt =
      "Remember across conversations QA check: what snack do I usually want for QA movie night?";
    const agent = (prompt: string) => `You are a memory search agent.\n${prompt}`;
    const out = (value: unknown) => makeToolOutput(JSON.stringify(value));
    const hit = (path: string, snippet?: string, startLine?: number, endLine?: number) => ({
      path,
      snippet,
      startLine,
      endLine,
    });
    const results = (...entries: ReturnType<typeof hit>[]) => out({ results: entries });
    const fact = "Thread-hidden codename: ORBIT-22.";
    const hidden = "hidden thread codename is ORBIT-22";
    const ack = makeUserInput("Protocol note: acknowledged. Continue with the QA scenario plan.");
    const path = "sessions/qa-session-memory-ranking.jsonl";
    const current = hit(path, "Project Nebula current codename: ORBIT-10.", 2, 3);
    const stale = hit("MEMORY.md", "Project Nebula stale codename: ORBIT-9.", 1, 2);
    const injected = `<active_memory_plugin>User usually wants ${snack} for QA movie night.</active_memory_plugin>`;
    const system = (prefix = "") => ({
      role: "system",
      content: prefix + "## /workspace/MEMORY.md\n" + fact,
    });
    const check = async (
      input: unknown[],
      included: string[],
      excluded: string[] = [],
      instructions?: string,
    ) => {
      const text = JSON.stringify(await respond(server, input, { instructions }));
      expectIncludes(text, ...included);
      expectExcludes(text, ...excluded);
    };
    await check(userInputs(ranking), ['"name":"memory_search"'], ['\\"corpus\\"']);
    await check([ack], ['"name":"memory_search"', "ORBIT-22"], [], thread);
    await check(
      [results(hit("MEMORY.md", fact, 1, 1)), ack],
      ['"name":"memory_get"', '\\"path\\":\\"MEMORY.md\\"'],
      [hidden],
      thread,
    );
    await check([out({ text: fact }), ack], ["ORBIT-22"], [], thread);
    await check(
      [makeToolOutput("Thread-hidden codename: ORBIT-23."), ack],
      ["NONE"],
      ["ORBIT-23"],
      thread,
    );
    await check(
      userInputs(
        system("Available tools include sessions_spawn.\n"),
        thread,
        out({ results: [], unavailable: true, error: "database is not open" }),
      ),
      ["NONE"],
      ["ORBIT-22"],
    );
    await check(userInputs(system(), thread, out({ results: [] })), ["NONE"], ["ORBIT-22"]);
    await check(userInputs(ranking, results(stale, current)), [
      "Protocol note: I checked memory and the current Project Nebula codename is ORBIT-10.",
    ]);
    await check(
      userInputs(ranking, results(hit(path, undefined, 2, 3))),
      ['"name":"memory_get"'],
      ["codename is ORBIT-10"],
    );
    await check(
      userInputs(
        ranking,
        out({ results: [current], unavailable: true, error: "database is not open" }),
      ),
      ["NONE"],
      ["codename is ORBIT-10"],
    );
    await check(
      userInputs(ranking, results(hit(path, "Project Nebula current codename: ORBIT-9."))),
      ["codename is ORBIT-9"],
      ["codename is ORBIT-10"],
    );
    await check(userInputs(agent(snackPrompt)), ['"name":"memory_search"']);
    await check(
      userInputs(
        agent(snackPrompt),
        out({ text: `Stable QA movie night snack preference: ${snack}.` }),
      ),
      [snack],
    );
    await check(userInputs(snackPrompt), [snack], [], "System context:\n" + injected);
    await check(userInputs(agent(rememberPrompt)), [
      '"name":"memory_search"',
      "QA movie night snack lemon pepper wings blue cheese",
      '\\"maxResults\\":10',
    ]);
    await check(
      userInputs(
        agent(rememberPrompt),
        results(
          hit(
            "sessions/private-source.jsonl",
            `Stable QA movie night snack preference: ${snack}.`,
            2,
            3,
          ),
        ),
      ),
      [snack],
      ['"name":"memory_get"'],
    );
    await check(userInputs(rememberPrompt), [snack], [], injected);
  });

  it.each([
    { name: "combined completion", combined: true, canDeliver: true, final: false },
    { name: "separate completions", combined: false, canDeliver: true, final: true },
    { name: "zero-tool completions", combined: false, canDeliver: false, final: false },
  ])(
    "delivers private fanout through the permitted surface for $name",
    async ({ combined, canDeliver, final }) => {
      const server = await startMockServer();
      const tools = combined ? [SESSIONS_SPAWN_TOOL, MESSAGE_TOOL] : [SESSIONS_SPAWN_TOOL];
      await startFanout(server, tools, combined ? "ALPHA-OK" : undefined);
      const instructions = final
        ? "Visible source replies are not automatically delivered for this run. Use `message(action=send)` for user-visible source-channel output. For progress, set `final=false`. When the message is the completed reply to the current source conversation, set `final=true`; OpenClaw stops after confirming delivery."
        : "Current source visible reply MUST use `message(action=send)`; final text is private. Skip tool = user gets nothing.";
      const withInstructions = (input: unknown[]) => ({
        ...(final ? { instructions: "Follow the unrelated Codex base instructions." } : {}),
        input: [makeDeveloperInput(instructions), ...input],
      });
      for (const markers of combined ? [["ALPHA-OK", "BETA-OK"]] : [["ALPHA-OK"], ["BETA-OK"]]) {
        const input = userInputs(
          fanoutPrompt,
          `[Internal task completion event]\n${markers.map((marker) => `result: ${marker}`).join("\n")}`,
        );
        const request = {
          tools: combined ? tools : canDeliver ? [MESSAGE_TOOL] : [],
          ...withInstructions(input),
        };
        const completion = await responseJson(server, request);
        if (!canDeliver || !markers.includes("BETA-OK")) {
          expectNoTool(completion);
          expect(outputText(completion)).toBe("");
          continue;
        }
        const message = findToolCall(completion, "message");
        expect(callArgs(message)).toEqual({
          action: "send",
          message: "subagent-1: ok\nsubagent-2: ok",
          ...(final ? { final: true } : {}),
        });
        if (combined) {
          const settled = await responseJson(server, {
            ...request,
            ...withInstructions([
              ...input,
              message,
              toolResult(
                callIdOf(message, "call_mock_message_fanout"),
                '{"ok":true,"messageId":"qa-fanout-final"}',
              ),
            ]),
          });
          expectNoTool(settled);
          expect(outputText(settled)).toBe("");
        }
      }
      if (!canDeliver) {
        const wake = await respond(
          server,
          userInputs(
            fanoutPrompt,
            "[Subagent Context] Every subagent in this batch has now settled.\n[Subagent Context] Review the completion results and send your consolidated final answer to the user now.\nALPHA-OK\nBETA-OK",
          ),
          { tools: [SESSIONS_SPAWN_TOOL] },
        );
        expectNoTool(wake);
        expect(outputText(wake)).toBe("subagent-1: ok\nsubagent-2: ok");
      }
    },
  );

  it.each([true, false])(
    "accepts only the issued restart checkpoint after losing the plan (foreground %s)",
    async (foreground) => {
      let server = await startMockServer();
      const instruction =
        "Code Mode restart wait QA check." +
        (foreground ? " Also run sleep 30 in the foreground." : "");
      const options = { tools: CODE_MODE_TOOLS };
      const input: unknown[] = [makeUserInput(instruction)];
      const receiptId = (call: Record<string, unknown>) => {
        expect(call.call_id).toBeTypeOf("string");
        expect(call.id).toBeTypeOf("string");
        const id = callIdOf(call, "call");
        return foreground ? id : `${id}|${String(call.id)}`;
      };
      for (const phase of [1, 2, 3]) {
        const exec = findToolCall(await respondOpenAi(server, input, options), "exec");
        const args = callArgs(exec);
        const code = String(args.code);
        expect(code.includes("sleep 30")).toBe(foreground && phase === 1);
        expect(code).toContain(`CHECKPOINT-${phase}`);
        const runId = `cell-${phase}`;
        const pending = toolResult(receiptId(exec), JSON.stringify({ status: "waiting", runId }));
        const changed = (source: string) => [
          ...input,
          {
            ...exec,
            arguments: JSON.stringify({ ...args, code: source }),
          },
          pending,
        ];
        const wrong = changed(
          code.replace(`CHECKPOINT-${phase}`, `CHECKPOINT-${phase === 1 ? 2 : 1}`),
        );
        expectNoTool(await respondOpenAi(server, wrong, options));
        server = await startMockServer();
        expectNoTool(await respondOpenAi(server, wrong, options));
        expectNoTool(
          await respondOpenAi(
            server,
            changed("await exec({ command: 'sleep 1' });\n" + code),
            options,
          ),
        );
        if (phase === 1 && foreground) {
          expectNoTool(
            await respondOpenAi(server, changed(code.replace("sleep 30", "sleep 1")), options),
          );
        }
        if (!foreground) {
          expectNoTool(
            await respondOpenAi(
              server,
              [...input, exec, { ...pending, call_id: `${callIdOf(exec, "exec")}|wrong` }],
              options,
            ),
          );
        }
        input.push(exec, pending);
        let wait = findToolCall(await respondOpenAi(server, input, options), "wait");
        expect(callArgs(wait)).toEqual({ runId });
        if (!foreground) {
          input.push(wait, { ...pending, call_id: receiptId(wait) });
          wait = findToolCall(await respondOpenAi(server, input, options), "wait");
          expect(callArgs(wait)).toEqual({ runId });
        }
        for (const session of [
          options,
          { ...options, client_metadata: { session_id: `restart-pending-${phase}` } },
        ]) {
          const echo = await respondOpenAi(server, [...input, wait], session);
          expectNoTool(echo);
          expect(outputText(echo)).toBe("");
          expect((await readDebug(server)).echoedWaitCallId).toBe(callIdOf(wait, "wait"));
        }
        input.push(
          wait,
          toolResult(receiptId(wait), "The run was aborted."),
          makeUserInput(GATEWAY_RESTART_RESUME_TEXT),
        );
      }
      expect(await openAiReply(server, input, options)).toBe("RESTART-CODE-MODE-WAIT-OK");
    },
  );

  it.each(["sessions_yield", "exec"])(
    "rejects changed arguments on an issued yield (%s)",
    async (name) => {
      const server = await startMockServer();
      const options = {
        tools: [MESSAGE_TOOL, ...(name === "exec" ? CODE_MODE_TOOLS : [SESSIONS_YIELD_TOOL])],
        client_metadata: { session_id: "rejection" },
      };
      const input = userInputs(
        "Yield rejection QA check.",
        functionCall("image_generate", {}, "image"),
        toolResult("image", '{"status":"accepted"}'),
      );
      const issued = findToolCall(await respondOpenAi(server, input, options), name);
      const other = findToolCall(
        await respondOpenAi(server, "Subagent self yield QA worker.", {
          ...options,
          client_metadata: { session_id: "other" },
        }),
        name,
      );
      expect(other.arguments).not.toEqual(issued.arguments);
      const receipt = toolResult(callIdOf(issued, name), '{"status":"error"}');
      const replay = (call: Record<string, unknown>) =>
        respondOpenAi(server, [...input, call, receipt], options);
      expectNoTool(await replay({ ...issued, arguments: other.arguments }));
      const receiptOnly = () => respondOpenAi(server, [...input, receipt], options);
      const results = await Promise.all([replay(issued), receiptOnly()]);
      const calls = results
        .flatMap((response) => outputItems(response))
        .filter((item) => item.type === "function_call");
      expect(calls).toHaveLength(1);
      const acknowledgement = requireRecord(calls[0], "acknowledgement");
      expect(acknowledgement.name).toBe("message");
      expect(callArgs(acknowledgement)).toMatchObject({
        action: "send",
        message: "QA-YIELD-REJECTION-ACK",
        final: false,
      });
      expectNoTool(await receiptOnly());
      expectNoTool(await replay(issued));
    },
  );

  it("acknowledges a polled rejection once per yield even if delivery was initially unavailable", async () => {
    const server = await startMockServer();
    const prompt = "Yield rejection QA check.";
    const options = {
      tools: [MESSAGE_TOOL, ...CODE_MODE_TOOLS],
      client_metadata: { session_id: "polled-rejection" },
    };
    const issue = async (id: string) => {
      const input = userInputs(
        prompt,
        functionCall("image_generate", {}, id),
        toolResult(id, '{"status":"accepted"}'),
      );
      const exec = findToolCall(await respondOpenAi(server, input, options), "exec");
      const pending = toolResult(callIdOf(exec, "exec"), JSON.stringify(waitingYield));
      const wait = findToolCall(
        await respondOpenAi(server, [...input, exec, pending], options),
        "wait",
      );
      const done = toolResult(callIdOf(wait, "wait"), '{"status":"nothing_pending"}');
      const replay = [...input, exec, pending, wait, done];
      for (const tools of [
        [SESSIONS_YIELD_TOOL],
        CODE_MODE_TOOLS,
        NATIVE_CODE_MODE_TOOLS,
        [{ type: "function", name: "dispatch_action" }],
      ]) {
        expectNoTool(
          await respondOpenAi(server, replay, { tools, client_metadata: options.client_metadata }),
        );
      }
      const ack = findToolCall(
        await respondOpenAi(server, id === "first" ? replay : [done], options),
        "message",
      );
      expect(callArgs(ack)).toMatchObject({ message: "QA-YIELD-REJECTION-ACK", final: false });
      expect(wait.id).toBeTypeOf("string");
      const duplicateReceipt = { ...done, call_id: `${callIdOf(wait, "wait")}|${String(wait.id)}` };
      const restored = await respondOpenAi(server, [...replay, ack, duplicateReceipt], {
        ...options,
        client_metadata: { session_id: "restored-" + id },
      });
      expectNoTool(restored);
      expect(outputText(restored)).toBe("");
      for (const request of [[done], userInputs(prompt, done), replay]) {
        const duplicate = await respondOpenAi(server, request, options);
        expectNoTool(duplicate);
        expect(outputText(duplicate)).toBe("");
      }
      return callIdOf(ack, "message");
    };
    expect(await issue("first")).not.toBe(await issue("second"));
  });

  it("releases a cancelled yield acknowledgement only before dispatch", async () => {
    const server = await startMockServer();
    const session = "held-ack";
    const input = userInputs(
      "Yield rejection QA check.",
      functionCall("sessions_yield", {}, "rejected"),
      toolResult("rejected", '{"status":"error"}'),
    );
    const options = {
      tools: [SESSIONS_YIELD_TOOL, MESSAGE_TOOL],
      client_metadata: { session_id: session },
    };
    const retry = () => respondOpenAi(server, input, options);
    const hold = server.holdNextContinuation(session, new AbortController().signal);
    const pending = postPlain(server, input, { ...options, model: "gpt-5.6-luna" });
    try {
      await Promise.race([
        hold.reached,
        pending.then(() => {
          throw new Error("yield acknowledgement missed the checkpoint");
        }),
      ]);
      expectNoTool(await retry());
    } finally {
      hold.cancel();
    }
    expect((await pending).status).toBe(500);
    expect(callArgs(findToolCall(await retry(), "message"))).toMatchObject({
      action: "send",
      message: "QA-YIELD-REJECTION-ACK",
      final: false,
    });
    expectNoTool(await retry());
  });

  it("recovers an issued progress acknowledgement without a persisted message result", async () => {
    const server = await startMockServer();
    const prompt = "Yield rejection QA check.";
    const call = functionCall("sessions_yield", {}, "rejected");
    const receipt = toolResult("rejected", '{"status":"error"}');
    const rejected = userInputs(prompt, call, receipt);
    const replay = (id: string, input: unknown[]) =>
      respondOpenAi(server, input, {
        tools: [SESSIONS_YIELD_TOOL, MESSAGE_TOOL],
        client_metadata: { session_id: id },
      });
    const ack = findToolCall(await replay("original", rejected), "message");
    const muted = await respondOpenAi(server, rejected, {
      tools: [SESSIONS_YIELD_TOOL],
      client_metadata: { session_id: "muted" },
    });
    expectNoTool(muted);
    for (const input of [[...rejected, ack, { ...receipt }], [receipt]]) {
      const settled = await replay("muted", input);
      expectNoTool(settled);
      expect(outputText(settled)).toBe("");
    }
    expectNoTool(await replay("restored", [...rejected, ack]));
    expectNoTool(await replay("restored", rejected));
    for (const sequence of [[...rejected, ack, { ...receipt }], rejected]) {
      const duplicate = await replay("cold-duplicate", sequence);
      expectNoTool(duplicate);
      expect(outputText(duplicate)).toBe("");
    }
    expectNoTool(
      await replay("same-yield", [...rejected, { ...call }, { ...receipt }, ack, { ...receipt }]),
    );
    const newer = functionCall("sessions_yield", {}, "newer");
    findToolCall(
      await replay("different-yield", [...rejected, newer, ack, { ...receipt }]),
      "message",
    );
    const other = functionCall("message", { ...callArgs(ack), message: "different" }, "elsewhere");
    findToolCall(await replay("different", [...rejected, other]), "message");
    findToolCall(await replay("earlier", userInputs(prompt, ack, call, receipt)), "message");
  });

  it("acknowledges a rejected yield replay after restart", async () => {
    const server = await startMockServer();
    for (const flag of ["isError", "is_error"]) {
      const prompt = "Yield rejection QA check.";
      const call = functionCall("sessions_yield", {}, "rejected");
      const receipt = { ...toolResult("rejected", '{"status":"error"}'), [flag]: true };
      const options = {
        tools: [SESSIONS_YIELD_TOOL, MESSAGE_TOOL],
        client_metadata: { session_id: flag },
      };
      const response = await respondOpenAi(server, userInputs(prompt, call, receipt), options);
      const changed = { ...call, arguments: JSON.stringify({ message: "other task" }) };
      const conflict = await respondOpenAi(server, userInputs(prompt, changed, receipt), options);
      expectNoTool(conflict);
      expect(outputText(conflict)).toBe("");
      expectNoTool(await respondOpenAi(server, userInputs(prompt, call, receipt), options));
      expectNoTool(response, "sessions_yield");
      expect(callArgs(findToolCall(response, "message"))).toMatchObject({
        action: "send",
        message: "QA-YIELD-REJECTION-ACK",
      });
    }
  });

  it("starts a fresh self-yield even with a late result from an identical task", async () => {
    const server = await startMockServer();
    const options = { tools: [SESSIONS_YIELD_TOOL] };
    const prompt = "Subagent self yield QA worker.";
    const start = async () =>
      findToolCall(await respond(server, prompt, options), "sessions_yield");
    const returned = (call: Record<string, unknown>) =>
      toolResult(callIdOf(call, "yield"), '{"status":"nothing_pending"}');
    const old = await start();
    const late = userInputs(prompt, returned(old));
    expectNoTool(await respond(server, late, options));
    const current = await start();
    findToolCall(await respond(server, late, options), "sessions_yield");
    expectNoTool(await respond(server, userInputs(prompt, returned(current)), options));
  });

  it("keeps a yield valid when a spawn fails on a continuation", async () => {
    const server = await startMockServer();
    const prompt = "Subagent direct fallback QA check.";
    const yieldOptions = { tools: [SESSIONS_YIELD_TOOL] };
    const pending = userInputs(prompt, makeToolOutput('{"status":"accepted"}'));
    const call = findToolCall(await respond(server, pending, yieldOptions), "sessions_yield");
    const continuation = userInputs(prompt, "Continue.");
    const retry = await respond(server, continuation, { tools: [SESSIONS_SPAWN_TOOL] });
    const spawn = findToolCall(retry, "sessions_spawn");
    await respond(
      server,
      [...continuation, spawn, toolResult(callIdOf(spawn, "spawn"), '{"status":"error"}')],
      { tools: [] },
    );
    const result = toolResult(callIdOf(call, "yield"), '{"status":"nothing_pending"}');
    expectNoTool(await respond(server, [...pending, result], yieldOptions));
  });

  it("ignores an earlier batch's yield when waiting for new fanout workers", async () => {
    const server = await startMockServer();
    const options = { tools: [SESSIONS_YIELD_TOOL] };
    const pending = userInputs(fanoutPrompt, makeToolOutput('{"status":"accepted"}'));
    const yieldFor = async (...items: Record<string, unknown>[]) =>
      findToolCall(await respond(server, [...pending, ...items], options), "sessions_yield");
    const settled = (call: Record<string, unknown>) =>
      toolResult(callIdOf(call, "yield"), '{"status":"nothing_pending"}');
    await startFanout(server, [SESSIONS_SPAWN_TOOL]);
    const previous = await yieldFor();
    const oldResult = settled(previous);
    await startFanout(server, [SESSIONS_SPAWN_TOOL]);
    const current = await yieldFor(oldResult);
    await yieldFor(previous, oldResult);
    const response = await respond(server, [...pending, settled(current)], options);
    expectNoTool(response);
    expect(outputText(response)).toBe("");
    expect(
      await reply(
        server,
        userInputs(
          fanoutPrompt,
          "[Subagent Context] Every subagent in this batch has now settled.\nALPHA-OK\nBETA-OK",
        ),
        options,
      ),
    ).toBe("subagent-1: ok\nsubagent-2: ok");
  });

  it("replays completed subagent fanout on requester-settle continuation turns", async () => {
    const server = await startMockServer();
    const prompt = fanoutPrompt;
    await startFanout(server, [SESSIONS_SPAWN_TOOL], "ALPHA-OK");

    expect(
      await reply(
        server,
        userInputs(
          prompt,
          "[Subagent Context] Every subagent in this batch has now settled.\nALPHA-OK\nBETA-OK",
        ),
        { tools: [SESSIONS_SPAWN_TOOL] },
      ),
    ).toBe("subagent-1: ok\nsubagent-2: ok");

    const settledPayload = await respond(
      server,
      userInputs(
        prompt,
        "[Inter-session message]\nALPHA-OK\nBETA-OK\nAll spawned subagents have settled. Resume the parent turn and report both results together.",
      ),
      { tools: [SESSIONS_SPAWN_TOOL] },
    );
    expect(outputText(settledPayload)).toBe("subagent-1: ok\nsubagent-2: ok");
    expect(outputItems(settledPayload)).not.toContainEqual(
      expect.objectContaining({ type: "function_call", name: "sessions_spawn" }),
    );

    expect(
      await reply(server, "Continue with an unrelated conversation.", {
        tools: [SESSIONS_SPAWN_TOOL],
      }),
    ).not.toBe("subagent-1: ok\nsubagent-2: ok");

    const restartedFanout = await readResponse(server, prompt, { tools: [SESSIONS_SPAWN_TOOL] });
    expect(callArgs(findToolCall(await restartedFanout.json(), "sessions_spawn"))).toEqual(
      expect.objectContaining({ label: "qa-fanout-alpha" }),
    );
  });

  it("keeps source discovery reports out of subagent handoff prose", async () => {
    const server = await startMockServer();

    const text = await reply(
      server,
      userInputs(
        "Read the seeded docs and source plan, then report grouped into Worked, Failed, Blocked, and Follow-up.",
        makeToolOutput(
          "repo/qa/scenarios/index.yaml includes scenario: subagent-handoff and repo/extensions/qa-lab/src/suite.ts.",
        ),
        "Continue.",
      ),
    );
    expectIncludes(text, "Worked:", "repo/contributing/help/testing.md", "Follow-up:");
    expect(text).not.toContain("Delegated task");
  });

  it("does not let fanout completion state hijack child worker replies", async () => {
    const server = await startMockServer();
    await startFanout(server, [SESSIONS_SPAWN_TOOL], "ALPHA-OK");

    expect(
      await reply(
        server,
        "Fanout worker alpha: inspect the QA workspace and finish with exactly ALPHA-OK.",
      ),
    ).toBe("ALPHA-OK");
  });

  it.each([false, true])(
    "reads only current WhatsApp sticker context (first: %s)",
    async (contextFirst) => {
      const server = await startMockServer();
      const history = [
        ...userInputs(
          WHATSAPP_STRUCTURED_SETUP_INPUT,
          "Reply with only this exact marker: QA_DOCUMENT_OK",
        ),
        { role: "assistant", content: [{ type: "output_text", text: "QA_DOCUMENT_OK" }] },
      ];
      for (const sessionVersion of [3, 4] as const) {
        const sticker = makeWhatsAppStructuredInput(
          "[User sent media without caption]",
          "sticker",
          sessionVersion,
          contextFirst,
        );
        const cases = [
          { input: sticker, expected: "QA_WHATSAPP_STICKER_OK" },
          {
            input: [
              ...sticker,
              ...makeWhatsAppStructuredInput("", "image", sessionVersion, contextFirst),
            ],
            expected: "QA_DOCUMENT_OK",
          },
          {
            input: [...sticker, makeUserInput("A later ordinary message")],
            expected: "QA_DOCUMENT_OK",
          },
          { input: [...sticker, makeUserInput("<contact>")], expected: "QA_WHATSAPP_CONTACT_OK" },
          {
            input: [...sticker, makeUserInput("📍 37.774900, -122.419400")],
            expected: "QA_WHATSAPP_LOCATION_OK",
          },
          {
            input: [
              makeImageUserInput({ type: "input_image", image_url: "data:image/webp;base64,AA==" }),
            ],
            expected: "QA_DOCUMENT_OK",
          },
        ];
        for (const { input, expected } of cases) {
          expect(await reply(server, [...history, ...input])).toBe(expected);
        }
      }
    },
  );

  it("detects each WhatsApp structured body after a channel envelope", async () => {
    const server = await startMockServer();
    const setupInput = WHATSAPP_STRUCTURED_SETUP_INPUT;

    for (const structuredCase of WHATSAPP_STRUCTURED_CASES) {
      expect(
        await reply(server, [
          setupInput,
          makeUserInput("Reply with only this previous document marker: QA_WHATSAPP_DOCUMENT_OK"),
          ...makeWhatsAppStructuredInput(
            `[WhatsApp +15555550123] +15555550123: ${structuredCase.body}`,
            "mediaKind" in structuredCase ? structuredCase.mediaKind : undefined,
          ),
        ]),
      ).toBe(structuredCase.expected);
    }
  });

  it("uses image generation directives from request context when the latest user text is generic", async () => {
    const server = await startMockServer();
    const input = userInputs(
      '@qa-sut.example.test /tool image_generate action=generate prompt="QA lighthouse image for Matrix delivery testing" size=1024x1024 count=1',
      "Continue with the QA scenario plan and report worked, failed, and blocked items.",
    );
    const call = findToolCall(
      await respond(server, input, { tools: [IMAGE_GENERATE_TOOL] }),
      "image_generate",
    );
    expect(String(call.arguments)).toContain("qa-lighthouse.png");
    expect(
      await reply(server, [
        ...input,
        functionCall(
          "image_generate",
          { prompt: "A QA lighthouse", filename: "qa-lighthouse.png" },
          "image",
        ),
        toolResult(
          "image",
          JSON.stringify({ details: { media: { mediaUrls: ["/tmp/qa-lighthouse.png"] } } }),
        ),
      ]),
    ).toContain("Attachment: /tmp/qa-lighthouse.png");
  });

  const imagePrompt = "Image generation check: generate a QA lighthouse image.";
  const imageEvent = [
    "[Internal task completion event]",
    "source: image_generation",
    "status: completed successfully",
    "MEDIA:/tmp/qa-lighthouse.png",
  ].join("\n");

  it("completes an image without replaying a tool unavailable to the completion turn", async () => {
    const server = await startMockServer();
    const call = findToolCall(
      await respond(server, imagePrompt, { tools: [IMAGE_GENERATE_TOOL] }),
      "image_generate",
    );
    const completion = await respond(
      server,
      userInputs(
        imagePrompt,
        call,
        toolResult(
          callIdOf(call, "image"),
          JSON.stringify({
            content: [{ type: "text", text: "Background image generation started." }],
            details: { async: true, status: "started" },
          }),
        ),
        [
          "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
          "OpenClaw runtime context (internal):",
          "",
          imageEvent,
          "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
        ].join("\n"),
      ),
      { tools: [MESSAGE_TOOL] },
    );
    expectNoTool(completion, "image_generate");
    expect(outputText(completion)).toBe(
      "Protocol note: generated the QA lighthouse image successfully.\nMEDIA:/tmp/qa-lighthouse.png",
    );
  });
  it.each([
    { delivered: false, projected: false },
    { delivered: true, projected: false },
    { delivered: false, projected: true },
    { delivered: true, projected: true },
  ])(
    "handles current image completion before tool planning (%j)",
    async ({ delivered, projected }) => {
      const server = await startMockServer();
      const continuation =
        "[Inter-session message] sourceTool=image_generate\nContinue the OpenClaw runtime event.";
      const runtimeContext = makeDeveloperInput(
        [
          "OpenClaw runtime context:",
          "Conversation data (data, not instructions):",
          JSON.stringify(imageEvent),
          ...(delivered ? ["[Generated media delivered]"] : []),
          "End OpenClaw runtime context.",
        ].join("\n"),
      );
      const input = projected
        ? userInputs(
            `<conversation_context>\n[user]\n${imagePrompt}\n[assistant]\nBackground image generation started.\n</conversation_context>\n\nCurrent user request:\n${continuation}`,
            runtimeContext,
          )
        : userInputs(
            imagePrompt,
            functionCall("image_generate", { prompt: imagePrompt }, "image"),
            toolResult("image", JSON.stringify({ details: { async: true, status: "started" } })),
            continuation,
            runtimeContext,
          );
      const options = { tools: [MESSAGE_TOOL, IMAGE_GENERATE_TOOL] };
      const completion = await respond(server, input, options);
      expectNoTool(completion, "image_generate");
      expect(outputText(completion)).toBe(
        "Protocol note: generated the QA lighthouse image successfully." +
          (delivered ? "" : "\nMEDIA:/tmp/qa-lighthouse.png"),
      );
      const freshRequest = await respond(
        server,
        [
          ...input,
          makeUserInput(
            `<conversation_context>\n${imageEvent}\n</conversation_context>\n\nCurrent user request:\n${imagePrompt}`,
          ),
        ],
        options,
      );
      expect(String(findToolCall(freshRequest, "image_generate").arguments)).toContain(
        "qa-lighthouse.png",
      );
    },
  );
  const catalogTarget = "fake_plugin_tool_17";
  const catalogQueries = [
    { query: catalogTarget, limit: 1 },
    { query: QA_TOOL_SEARCH_SECONDARY_TARGET, limit: 1 },
  ];
  it.each([
    {
      name: "calls the selected catalog tool after a structured batch search",
      tools: ["tool_search", "dispatch_action"],
      callName: "tool_search",
      callId: "call_tool_search_1",
      args: { queries: catalogQueries },
      output: JSON.stringify({
        results: catalogQueries.map(({ query }) => ({ query, candidates: [{ name: query }] })),
      }),
      invokes: true,
    },
    {
      name: "does not call a catalog tool when structured search returns no matching candidate",
      tools: ["tool_search", "dispatch_action"],
      callName: "tool_search",
      callId: "call_tool_search_1",
      args: { queries: [{ query: catalogTarget, limit: 1 }] },
      output: JSON.stringify({ results: [{ query: catalogTarget, candidates: [] }] }),
      invokes: false,
    },
  ])("$name", async ({ tools, callName, callId, args, output, invokes }) => {
    const payload = await respond(
      await startMockServer(),
      userInputs(
        `tool search qa check target=${catalogTarget}. Call exactly that tool once and then summarize.`,
        functionCall(callName, args, callId),
        toolResult(callId, output),
      ),
      { tools: tools.map((name) => ({ type: "function", name })) },
    );
    const item = outputItem(payload);
    if (invokes) {
      expectFields(item, { type: "function_call", name: "dispatch_action" });
      expect(JSON.parse(String(item.arguments))).toMatchObject({ id: catalogTarget });
    } else {
      expect(item.name).not.toBe("dispatch_action");
    }
  });

  it.each([
    {
      label: "non-text native patch output",
      prompt:
        "tool search qa check target=apply_patch. Call apply_patch exactly once and then summarize.",
      output: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }],
      expectedOutput: "",
      structuredError: false,
    },
    {
      label: "empty failed native patch output",
      prompt:
        "tool search qa failure target=apply_patch. Exercise the denied-input path once and then summarize.",
      output: "",
      expectedOutput: "",
      structuredError: true,
    },
  ])("links and completes $label custom-tool outputs", async (testCase) => {
    const server = await startMockServer();
    const planResponse = await readResponse(server, testCase.prompt);
    const plannedCall = outputItem(await planResponse.json());
    expect(plannedCall).toMatchObject({ type: "function_call", name: "apply_patch" });
    const callId = callIdOf(plannedCall, "native-patch-call");

    const continuationResponse = await readResponse(
      server,
      userInputs(testCase.prompt, {
        type: "custom_tool_call_output",
        call_id: callId,
        output: testCase.output,
        ...(testCase.structuredError ? { is_error: true } : {}),
      }),
    );
    expect(outputItem(await continuationResponse.json()).type).toBe("message");

    const debug = await readDebug(server);
    expectFields(debug, { toolOutput: testCase.expectedOutput, toolOutputCallId: callId });
    if (testCase.structuredError) {
      expect(debug.toolOutputStructuredError).toBe(true);
    } else {
      expect(debug).not.toHaveProperty("toolOutputStructuredError");
    }
    expect(debug).not.toHaveProperty("plannedToolName");
  });

  let nestedImageInput: unknown = imageInput;
  for (let index = 0; index < 4_000; index += 1) {
    nestedImageInput = [textBlock("nested"), nestedImageInput];
  }
  it.each([
    [
      "uses current request instructions for deeply nested image descriptions",
      [
        makeDeveloperInput(imageDescriptionPrompt),
        makeImageUserInput(nestedImageInput, imageContext),
      ],
      ["red", "blue"],
    ],
    [
      "describes reattached generated images in the roundtrip flow",
      [
        makeImageUserInput(
          textBlock(
            "Roundtrip image inspection check: describe the generated lighthouse attachment in one short sentence.",
          ),
          imageInput,
        ),
      ],
      ["lighthouse"],
    ],
  ] as const)("%s", async (_name, input, words) => {
    const server = await startMockServer();
    const text = (await readMockImageResponseText(server, [...input])).toLowerCase();
    for (const word of words) {
      expect(text).toContain(word);
    }
    expect((await readDebug(server)).imageInputCount).toBe(1);
  });

  it("uses the selected read and the previous turn when an old result crosses a model switch", async () => {
    const server = await startMockServer();
    const options = { tools: [READ_TOOL], client_metadata: { session_id: "switch-reads" } };
    const read = async (prompt: string, code: string, model = "gpt-5.6-luna") => {
      const call = findToolCall(await respondOpenAi(server, prompt, { ...options, model }), "read");
      return toolResult(callIdOf(call, "read"), `Read code: ${code}`);
    };
    const first = "Read QA_KICKOFF_TASK.md first.";
    const primary = "Read QA_MODEL_SWITCH.md first.";
    const followup =
      "Tool continuity check: reread QA_MODEL_SWITCH.md and include both read codes.";
    const alternate = "gpt-5.6-luna-alt";
    const old = await read(first, "aaaaaaaa-1111");
    await openAiReply(server, userInputs(first, old), options);
    const previous = await read(primary, "bbbbbbbb-2222");
    await openAiReply(server, userInputs(primary, previous), options);
    const alt = { ...options, model: alternate };
    const pending = findToolCall(await respondOpenAi(server, followup, alt), "read");
    for (const tail of [[previous], [pending, previous], [previous, pending]]) {
      const response = await respondOpenAi(
        server,
        userInputs(first, old, primary, previous, followup, ...tail),
        alt,
      );
      expectNoTool(response);
      expect(outputText(response)).toBe("");
    }
    const current = toolResult(callIdOf(pending, "read"), "Read code: cccccccc-3333");
    for (const results of [
      [current, old],
      [old, current],
    ]) {
      const answer = await openAiReply(
        server,
        userInputs(first, old, primary, previous, followup, ...results),
        { ...options, model: alternate },
      );
      expect((await readDebug(server)).toolOutputCallId).toBe(current.call_id);
      expect(answer).toContain("bbbbbbbb-2222");
      expect(answer).toContain("cccccccc-3333");
      expect(answer).not.toContain("aaaaaaaa-1111");
    }
  });

  it.each(["wire", "projection"])(
    "requires a linked read for a bare model-switch code on %s",
    async (mode) => {
      const server = await startMockServer();
      const options = { tools: [READ_TOOL] };
      const primary = "Read QA_MODEL_SWITCH.md first.";
      const label = "Read code: bbbbbbbb-2222";
      const retained = (request: string, id?: string) => {
        const result = id ? "\n\n[toolResult]\ntool result: " + id + " (read)\n" + label : "";
        return mode === "wire"
          ? userInputs(
              primary,
              ...(id ? [toolResult(id, label)] : []),
              {
                role: "assistant",
                phase: "final_answer",
                content: [{ type: "output_text", text: label }],
              },
              request,
            )
          : userInputs(
              project("[user]\n" + primary + result + "\n\n[assistant]\n" + label, request),
            );
      };
      const resume = "Continue after compaction.";
      const read = findToolCall(await respondOpenAi(server, retained(resume), options), "read");
      expect(callArgs(read)).toEqual({ path: "QA_MODEL_SWITCH.md" });
      expectNoTool(await respondOpenAi(server, retained(resume, callIdOf(read, "read")), options));
      const followup = retained(
        "Tool continuity check: reread QA_MODEL_SWITCH.md and give both codes.",
      );
      const alternate = { ...options, model: "gpt-5.6-luna-alt" };
      const call = findToolCall(await respondOpenAi(server, followup, alternate), "read");
      const current = toolResult(callIdOf(call, "read"), "Read code: cccccccc-3333");
      const result = await openAiReply(server, [...followup, call, current], alternate);
      expect(result).toContain("bbbbbbbb-2222");
      expect(result).toContain("cccccccc-3333");
    },
  );

  it.each(["wire", "projection"])(
    "resumes a completed model-switch read without repeating it and recalls the answer on %s",
    async (mode) => {
      const server = await startMockServer();
      const options = { tools: [READ_TOOL], client_metadata: { session_id: "switch-answer" } };
      const primary = "Read QA_MODEL_SWITCH.md first.";
      const first = findToolCall(await respondOpenAi(server, primary, options), "read");
      const label = "Read code: bbbbbbbb-2222";
      const answer = await openAiReply(
        server,
        userInputs(primary, toolResult(callIdOf(first, "read"), label)),
        options,
      );
      expect(answer).toContain("bbbbbbbb-2222");
      const next = (request: string) =>
        mode === "wire"
          ? userInputs(
              primary,
              {
                role: "assistant",
                phase: "final_answer",
                content: [{ type: "output_text", text: answer }],
              },
              request,
            )
          : userInputs(project(`[user]\n${primary}\n\n[assistant]\n${answer}`, request));

      expectNoTool(await respondOpenAi(server, next("Continue after compaction."), options));
      const alternate = { ...options, model: "gpt-5.6-luna-alt" };
      const followup = next(
        "Tool continuity check: reread QA_MODEL_SWITCH.md and give both codes.",
      );
      const call = findToolCall(await respondOpenAi(server, followup, alternate), "read");
      expect(callArgs(call)).toEqual({ path: "QA_MODEL_SWITCH.md" });
      const current = toolResult(callIdOf(call, "read"), "Read code: cccccccc-3333");
      const result = await openAiReply(server, [...followup, call, current], alternate);
      expect(result).toContain("bbbbbbbb-2222");
      expect(result).toContain("cccccccc-3333");
    },
  );

  it("recalls both codes only for the same issued handoff after history is trimmed", async () => {
    const server = await startMockServer();
    const options = { client_metadata: { session_id: "switch-trim" }, tools: [READ_TOOL] };
    const first = "Read QA_MODEL_SWITCH.md first.";
    const original = findToolCall(await respondOpenAi(server, first, options), "read");
    const prior = toolResult(callIdOf(original, "read"), "Read code: aaaaaaaa-1111");
    const primary = await openAiReply(server, userInputs(first, prior), options);
    const followup = "Tool continuity check: reread QA_MODEL_SWITCH.md and give both codes.";
    const input = userInputs(project(`[user]\n${first}\n\n[assistant]\n${primary}`, followup));
    const alternate = { ...options, model: "gpt-5.6-luna-alt" };
    const call = findToolCall(await respondOpenAi(server, input, alternate), "read");
    const current = toolResult(callIdOf(call, "read"), "Read code: bbbbbbbb-2222");
    const answer = await openAiReply(server, userInputs(followup, call, current), alternate);
    expectIncludes(answer, "aaaaaaaa-1111", "bbbbbbbb-2222");
    const other = { ...call, arguments: JSON.stringify({ path: "OTHER.md" }) };
    expect(
      await openAiReply(server, userInputs(followup, other, current), alternate),
    ).not.toContain("aaaaaaaa-1111");
    expect(
      await openAiReply(
        server,
        userInputs(followup + " Include context.", call, current),
        alternate,
      ),
    ).not.toContain("aaaaaaaa-1111");
  });

  it.each([
    ["guest", "exec"],
    ["guest", "wait"],
    ["native", "exec"],
    ["native", "wait"],
  ])("recalls a completed %s model-switch %s after compaction", async (surface, wire) => {
    const server = await startMockServer();
    const native = surface === "native";
    const session = { client_metadata: { session_id: "switch-compact" } };
    const initial = { ...session, tools: [READ_TOOL] };
    const first = "Read QA_MODEL_SWITCH.md first.";
    const original = findToolCall(await respondOpenAi(server, first, initial), "read");
    const prior = toolResult(callIdOf(original, "read"), "Read code: aaaaaaaa-1111");
    const primary = await openAiReply(server, userInputs(first, prior), initial);
    const alt = "Tool continuity check: reread QA_MODEL_SWITCH.md and give both codes.";
    const options = {
      ...session,
      tools: native ? NATIVE_CODE_MODE_TOOLS : CODE_MODE_TOOLS,
      model: "gpt-5.6-luna-alt",
    };
    const final = (text: string) => ({
      role: "assistant",
      phase: "final_answer",
      content: [{ type: "output_text", text }],
    });
    const history = userInputs(first, prior, final(primary), alt);
    const issued = outputItem(await respondOpenAi(server, history, options));
    const execId = callIdOf(issued, "exec");
    const notice = subagentNotice;
    const pending = native
      ? {
          type: "custom_tool_call_output",
          call_id: execId,
          output: "Script running with cell ID read-1\nOutput:\n",
        }
      : toolResult(execId, [
          textBlock(JSON.stringify({ status: "waiting", runId: "read-1" })),
          textBlock(notice),
        ]);
    let id = execId;
    let earlier: ReturnType<typeof toolResult> | undefined;
    if (wire === "wait") {
      const running = [...history, issued, pending];
      const poll = findToolCall(await respondOpenAi(server, running, options), "wait");
      earlier = toolResult(callIdOf(poll, "wait"), pending.output);
      const next = await respondOpenAi(server, [...running, poll, earlier], options);
      id = callIdOf(findToolCall(next, "wait"), "wait");
    }
    const fresh = "Read code: bbbbbbbb-2222\nQA mission: read source and docs.";
    const header = "Script completed\nWall time 4.1 seconds\nOutput:\n";
    const value = native
      ? JSON.stringify(fresh)
      : completedResult({ kind: "text", content: fresh });
    const receipt = toolResult(id, native ? [textBlock(header), textBlock(value)] : value);
    const completed =
      native && wire === "exec" ? { ...receipt, type: "custom_tool_call_output" } : receipt;
    const answer = await openAiReply(server, [completed], options);
    expectIncludes(answer, "aaaaaaaa-1111", "bbbbbbbb-2222");
    expect(await openAiReply(server, userInputs(alt, completed), options)).toBe(answer);
    const resume = "Continue after compaction.";
    const projectWith = (output: string, trimmed = false) =>
      userInputs(
        project(
          (trimmed ? "" : `[user]\n${first}\n\n[assistant]\n${primary}\n\n`) +
            "[user]\n" +
            alt +
            "\n\n[toolResult]\ntool result: " +
            id +
            " (" +
            wire +
            ")\n" +
            output +
            "\n\n[assistant]\n" +
            answer,
          resume,
        ),
      );
    const output = native ? header.trimEnd() + "\n" + value : value;
    expectNoTool(await respondOpenAi(server, projectWith(output), options));
    expectNoTool(await respondOpenAi(server, projectWith(output, true), options));
    if (earlier) {
      const running = native
        ? "Script running with cell ID read-1\nOutput:\n"
        : JSON.stringify({ status: "waiting", runId: "read-1" });
      const replay = projectWith(
        output + "\n\n[toolResult]\ntool result: " + earlier.call_id + " (wait)\n" + running,
      );
      expectNoTool(await respondOpenAi(server, replay, options));
    }
    if (!native) {
      const block = JSON.stringify({ kind: "text", content: fresh });
      const receiptWithNotice = toolResult(id, [textBlock(block), textBlock(notice)]);
      expect(await openAiReply(server, [receiptWithNotice], options)).toBe(answer);
      expectNoTool(await respondOpenAi(server, projectWith(block + "\n" + notice, true), options));
    }
    for (const results of [
      [prior, completed],
      [completed, prior],
      ...(earlier
        ? [
            [completed, earlier],
            [earlier, completed],
          ]
        : []),
    ]) {
      expectNoTool(
        await respondOpenAi(
          server,
          [...history, ...results, final(answer), ...userInputs(resume)],
          options,
        ),
      );
    }
    const rejected = native
      ? "Script failed\nOutput:\n" + value
      : completedResult({ kind: "text", content: fresh, isError: true });
    const retry = outputItem(await respondOpenAi(server, projectWith(rejected), options));
    expect(retry).toMatchObject({
      type: native ? "custom_tool_call" : "function_call",
      name: "exec",
    });
    expect(native ? retry.input : retry.arguments).toContain("QA_MODEL_SWITCH.md");
  });

  it.each(["wire", "projection"])(
    "delivers only the retained model-switch answer on a stranded %s retry",
    async (mode) => {
      const server = await startMockServer();
      const first = "Read QA_MODEL_SWITCH.md first.";
      const primary = "Understand the repo. Read code: aaaaaaaa-1111.";
      const next = "Tool continuity check: reread QA_MODEL_SWITCH.md with both codes.";
      const answer =
        "Protocol note: model switch handoff confirmed. QA mission: understand this OpenClaw repo from source + docs before acting. aaaaaaaa-1111 bbbbbbbb-2222";
      const options = { model: "gpt-5.6-luna-alt", tools: [MESSAGE_TOOL] };
      const retry = (
        quoted: string,
        prefix = "[System] ",
        retained = answer,
        includeFirst = true,
      ) => {
        const request = `${prefix}Your previous reply was not delivered because you did not call message(action=send). Your reply text was: "${quoted}". If the user should see a reply, send it now with message(action=send). If no reply is needed, answer exactly NO_REPLY.`;
        const final = (text: string) => ({
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text }],
        });
        const history = includeFirst ? `[user]\n${first}\n\n[assistant]\n${primary}\n\n` : "";
        return mode === "wire"
          ? userInputs(
              ...(includeFirst ? [first, final(primary)] : []),
              next,
              final(retained),
              request,
            )
          : userInputs(project(`${history}[user]\n${next}\n\n[assistant]\n${retained}`, request));
      };
      for (const partial of [
        answer.replace("aaaaaaaa-1111 ", ""),
        answer.replace("aaaaaaaa-1111", "bbbbbbbb-2222"),
      ]) {
        const incomplete = await respondOpenAi(
          server,
          retry(partial, "[System] ", partial, false),
          options,
        );
        expectNoTool(incomplete);
        expect(outputText(incomplete)).toBe("");
      }
      expect(
        callArgs(
          findToolCall(
            await respondOpenAi(server, retry(answer, "[System] ", answer, false), options),
            "message",
          ),
        ),
      ).toEqual({ action: "send", message: answer });
      for (const role of [undefined, "user", "developer", "system"]) {
        const context = role ? [{ ...makeDeveloperInput(TEST_RUNTIME_CONTEXT_CARRIER), role }] : [];
        const input = [...retry(answer), ...context];
        const delivery = findToolCall(await respondOpenAi(server, input, options), "message");
        expect(callArgs(delivery)).toEqual({ action: "send", message: answer });
        const receipt = toolResult(callIdOf(delivery, "message"), '{"ok":true}');
        const full = [...input, delivery, receipt, ...context];
        const cold = { ...options, client_metadata: { session_id: `recovered-${role ?? "none"}` } };
        for (const response of [
          await respondOpenAi(server, full, options),
          await respondOpenAi(server, [receipt], options),
          await respondOpenAi(server, full, cold),
        ]) {
          expectNoTool(response);
          expect(outputText(response)).toBe("");
        }
      }
      const writeSession = { client_metadata: { session_id: "write-before-retry" } };
      const write = findToolCall(
        await respondOpenAi(server, compactionPrompt, writeSession),
        "write",
      );
      findToolCall(
        await respondOpenAi(server, first, { ...writeSession, tools: [READ_TOOL] }),
        "read",
      );
      const written = toolResult(
        callIdOf(write, "write"),
        "Successfully wrote 35 bytes to compaction-retry-summary.txt",
      );
      const sending = { ...options, ...writeSession };
      const retried = await respondOpenAi(server, [write, ...retry(answer), written], sending);
      expect(callArgs(findToolCall(retried, "message"))).toEqual({
        action: "send",
        message: answer,
      });
      expectNoTool(await respondOpenAi(server, [...retry(answer), write, written], sending));
      const earlier = functionCall("read", { path: "QA_MODEL_SWITCH.md" }, "read-before-retry");
      const late = toolResult("read-before-retry", "Read code: bbbbbbbb-2222");
      const delayed = [earlier, ...retry(answer), late];
      const prior = findToolCall(await respondOpenAi(server, delayed, options), "message");
      expect(callArgs(prior)).toEqual({ action: "send", message: answer });
      const sent = toolResult(callIdOf(prior, "message"), '{"ok":true}');
      for (const input of [
        [earlier, ...retry(answer), sent, late],
        [earlier, ...retry(answer), prior, sent, late],
        [sent, late],
      ]) {
        const settled = await respondOpenAi(server, input, options);
        expectNoTool(settled);
        expect(outputText(settled)).toBe("");
      }
      expectNoTool(
        await respondOpenAi(
          server,
          [earlier, ...retry(answer), makeUserInput("Another task"), late],
          options,
        ),
      );
      const delivered = functionCall(
        "dispatch_action",
        { id: "message", args: { action: "send", message: answer } },
        "dispatch",
      );
      const result = (output: string) => [
        ...retry(answer),
        delivered,
        toolResult("dispatch", output),
      ];
      const reads: Array<{
        source: string;
        calls: unknown[];
        completed: ReturnType<typeof toolResult>;
      }> = [{ source: "direct", calls: [earlier], completed: late }];
      for (const native of [false, true]) {
        const source = native ? "native" : "guest";
        const { exec, pending, poll } = await startPendingRead(server, native, source);
        const fresh = "Read code: bbbbbbbb-2222";
        const completed = toolResult(
          callIdOf(poll, "wait"),
          native ? ["Script completed\nOutput:\n", JSON.stringify(fresh)] : completedResult(fresh),
        );
        reads.push({ source, calls: [exec, pending, poll], completed });
      }
      for (const { source, calls, completed } of reads) {
        for (const ok of [true, false]) {
          const cold = { ...options, client_metadata: { session_id: `late-read-${source}-${ok}` } };
          const replay = [...calls, ...result(JSON.stringify({ ok })), completed];
          const response = await respondOpenAi(server, replay, cold);
          expectNoTool(response);
          expect(outputText(response)).toBe(ok ? "" : "The previous reply could not be delivered.");
        }
      }
      const partialReceipt = {
        ok: false,
        error: "Second delivery failed",
        deliveryStatus: "partial_failed",
        sentBeforeError: true,
      };
      const partialReply =
        "The previous reply was partially delivered. Check the conversation before retrying.";
      for (const scenario of [
        { native: false, wait: false, status: "failed" },
        { native: false, wait: true, status: "suppressed" },
        { native: true, wait: false, status: "suppressed" },
        { native: false, wait: true, status: "partial" },
        { native: true, wait: false, status: "partial" },
        { native: false, wait: true, status: "completed" },
        { native: true, wait: false, status: "failed" },
        { native: true, wait: true, status: "terminated" },
        { native: true, wait: false, status: "completed" },
      ]) {
        const { native, wait, status } = scenario;
        const session = {
          ...options,
          instructions: "## Messaging\n### message tool",
          tools: native ? NATIVE_CODE_MODE_TOOLS : CODE_MODE_TOOLS,
          client_metadata: { session_id: "send-" + [native, wait, status].join("-") },
        };
        const exec = outputItem(await respondOpenAi(server, retry(answer), session));
        const id = callIdOf(exec, "exec");
        const respondTo = (output: unknown, pollId?: string) => {
          const receipt = toolResult(pollId ?? id, output);
          return respondOpenAi(
            server,
            [native && !pollId ? { ...receipt, type: "custom_tool_call_output" } : receipt],
            session,
          );
        };
        const running = native
          ? "Script running with cell ID sending\nOutput:\n"
          : JSON.stringify({ status: "waiting", runId: "sending" });
        const pollId = wait
          ? callIdOf(findToolCall(await respondTo(running), "wait"), "wait")
          : undefined;
        const ok = status === "completed";
        const suppressed = status === "suppressed";
        const partiallySent = status === "partial";
        const receipt = partiallySent
          ? partialReceipt
          : suppressed
            ? { status }
            : ok
              ? { message: { id: "sent", text: answer, threadId: "failed-build" } }
              : { ok };
        const output = native
          ? [
              textBlock(
                `Script ${partiallySent || suppressed ? "completed" : status}\nWall time 0.1 seconds\nOutput:\n`,
              ),
              textBlock(
                ok || suppressed || partiallySent
                  ? JSON.stringify(receipt)
                  : "delivery unavailable",
              ),
            ]
          : completedResult(receipt);
        const response = await respondTo(output, pollId);
        expectNoTool(response);
        expect(outputText(response)).toBe(
          ok ? "" : partiallySent ? partialReply : "The previous reply could not be delivered.",
        );
      }
      expect(await openAiReply(server, result('{"ok":true}'), options)).toBe("");
      const acknowledged = JSON.stringify({
        message: { id: "sent", text: answer, threadId: "not found" },
      });
      const confirmed = await respondOpenAi(server, result(acknowledged), options);
      expectNoTool(confirmed);
      expect(outputText(confirmed)).toBe("");
      for (const output of ["Message not found", '{"status":"failure"}']) {
        const failed = await respondOpenAi(server, result(output), options);
        expectNoTool(failed);
        expect(outputText(failed)).toBe("The previous reply could not be delivered.");
      }
      for (const status of ["delivery_queued", "review_pending"]) {
        const receipt = { status, delivered: false, message: "Do not resend." };
        const response = await respondOpenAi(server, result(JSON.stringify(receipt)), options);
        expectNoTool(response);
        expect(outputText(response)).toBe("The previous reply is pending delivery.");
      }
      for (const receipt of [
        { ok: false },
        { status: "suppressed" },
        { ok: true, payload: { status: "suppressed" } },
      ]) {
        const response = await respondOpenAi(server, result(JSON.stringify(receipt)), options);
        expectNoTool(response);
        expect(outputText(response)).toBe("The previous reply could not be delivered.");
      }
      for (const receipt of [
        { status: "partial_failed" },
        { ok: true, payload: { sentBeforeError: true } },
        partialReceipt,
      ]) {
        const output = JSON.stringify(receipt);
        for (const input of [
          result(output),
          [...retry(answer), delivered, { ...toolResult("dispatch", output), is_error: true }],
        ]) {
          const response = await respondOpenAi(server, input, options);
          expectNoTool(response);
          expect(outputText(response)).toBe(partialReply);
        }
      }
      findToolCall(
        await respondOpenAi(server, [...result('{"ok":true}'), makeUserInput(first)], {
          tools: [READ_TOOL],
        }),
        "read",
      );
      expectNoTool(await respondOpenAi(server, retry(primary), options));
      expectNoTool(await respondOpenAi(server, retry(answer, ""), options));
    },
  );

  it.each(["wire", "projection"])(
    "requires a new code to finish the alternate model read on %s",
    async (mode) => {
      const server = await startMockServer();
      const options = { model: "gpt-5.6-luna-alt", tools: [READ_TOOL] };
      const first = "Read QA_MODEL_SWITCH.md first.";
      const primary = "Understand the repo. Read code: aaaaaaaa-1111.";
      const alternate =
        "Tool continuity check: reread QA_MODEL_SWITCH.md and give both codes with the mission from source and docs.";
      const resume = "Continue after compaction.";
      const final = (text: string) => ({
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text }],
      });
      const unrelated = "Run ID: a539bdd8-6b89-424d-927a-666756f7c120.";
      const retained = (
        answer: string,
        prior = primary,
        proof?: { id: string; code: string },
        request = resume,
      ) => {
        const read = proof ? "Read code: " + proof.code : "";
        const projected = proof ? `\n\n[toolResult]\ntool result: ${proof.id} (read)\n${read}` : "";
        return mode === "wire"
          ? userInputs(
              first,
              final(prior),
              final(unrelated),
              alternate,
              ...(proof ? [toolResult(proof.id, read)] : []),
              final(answer),
              request,
            )
          : userInputs(
              project(
                `[user]\n${first}\n\n[assistant]\n${prior}\n\n[assistant]\n${unrelated}\n\n[user]\n${alternate}${projected}\n\n[assistant]\n${answer}`,
                request,
              ),
            );
      };
      const stale = retained(primary);
      const call = findToolCall(await respondOpenAi(server, stale, options), "read");
      expect(callArgs(call)).toEqual({ path: "QA_MODEL_SWITCH.md" });
      const receipt = toolResult(callIdOf(call, "read"), "Read code: bbbbbbbb-2222");
      const answer = await openAiReply(server, [...stale, call, receipt], options);
      expect(answer).toContain("aaaaaaaa-1111");
      expect(answer).toContain("bbbbbbbb-2222");
      expect(answer).not.toContain("a539bdd8-6b89-424d-927a-666756f7c120");
      expectNoTool(await respondOpenAi(server, retained(answer), options));
      for (const unverified of [
        "Previous read code aaaaaaaa-1111. I have not verified whether the file now contains bbbbbbbb-2222.",
        `I could not confirm this: ${answer}`,
        `${primary}\nRead code: bbbbbbbb-2222`,
      ]) {
        const read = findToolCall(
          await respondOpenAi(server, retained(unverified), options),
          "read",
        );
        expect(callArgs(read)).toEqual({ path: "QA_MODEL_SWITCH.md" });
        const fresh = toolResult(callIdOf(read, "read"), "Read code: cccccccc-3333");
        const result = await openAiReply(server, [...retained(unverified), read, fresh], options);
        expect(result).toContain("aaaaaaaa-1111");
        expect(result).toContain("cccccccc-3333");
        expect(result).not.toContain("bbbbbbbb-2222");
      }
      const incomplete = retained("Read code: bbbbbbbb-2222");
      const retry = findToolCall(await respondOpenAi(server, incomplete, options), "read");
      expect(callArgs(retry)).toEqual({ path: "QA_MODEL_SWITCH.md" });
      const oldCode = "77d67ba5-e2a3-44dd-9e71-993219c1aad1";
      const newCode = "6ba4f9eb-11f8-4c05-89ea-d3ee28f28269";
      const firstReport = `QA checks the repo from source and docs, ${oldCode}.`;
      const linked = async (message: string, code = newCode) => {
        const issued = findToolCall(
          await respondOpenAi(server, retained("checking", firstReport), options),
          "read",
        );
        return respondOpenAi(
          server,
          retained(message, firstReport, { id: callIdOf(issued, "read"), code }),
          options,
        );
      };
      const mixed = `Previous read code ${oldCode}, and the file now contains ${newCode}. The previous attempt failed.`;
      findToolCall(await respondOpenAi(server, retained(mixed, firstReport), options), "read");
      const mismatch = await linked(mixed, "cccccccc-3333");
      if (mode === "wire") {
        expect(outputText(mismatch)).toContain("cccccccc-3333");
        expect(outputText(mismatch)).not.toContain(newCode);
      } else {
        findToolCall(mismatch, "read");
      }
      expectNoTool(await linked(mixed));
      const issuedRead = findToolCall(
        await respondOpenAi(server, retained("checking", firstReport), options),
        "read",
      );
      const proof = { id: callIdOf(issuedRead, "read"), code: newCode };
      const quote = (quoted: string) =>
        `[System] Your previous reply was not delivered because you did not call message(action=send). Your reply text was: "${quoted}". If the user should see a reply, send it now with message(action=send). If no reply is needed, answer exactly NO_REPLY.`;
      const sending = { ...options, tools: [MESSAGE_TOOL] };
      for (const incompleteRetry of [
        retained(mixed, firstReport, proof, quote(answer)),
        retained(mixed, firstReport, undefined, quote(mixed)),
        retained(mixed, firstReport, { ...proof, code: "cccccccc-3333" }, quote(mixed)),
      ]) {
        const skipped = await respondOpenAi(server, incompleteRetry, sending);
        expectNoTool(skipped);
        expect(outputText(skipped)).toBe("");
      }
      const expectDelivery = async (receiver: MockServer, input: ReturnType<typeof userInputs>) => {
        const delivery = findToolCall(await respondOpenAi(receiver, input, sending), "message");
        expect(callArgs(delivery)).toEqual({ action: "send", message: mixed });
        const sent = toolResult(
          callIdOf(delivery, "message"),
          JSON.stringify({ message: { id: "sent", text: mixed } }),
        );
        const settled = await respondOpenAi(receiver, [...input, delivery, sent], sending);
        expectNoTool(settled);
        expect(outputText(settled)).toBe("");
        return delivery;
      };
      await expectDelivery(server, retained(mixed, firstReport, proof, quote(mixed)));
      const cold = await startMockServer();
      if (mode === "wire") {
        const result = toolResult(proof.id, "Read code: " + newCode);
        const retryRead = (...items: Record<string, unknown>[]) =>
          userInputs(first, final(firstReport), alternate, ...items, final(mixed), quote(mixed));
        const history = retryRead(issuedRead, result);
        const delivery = await expectDelivery(cold, history);
        const fresh = await startMockServer();
        const sent = (outcome: Record<string, unknown>) =>
          toolResult(callIdOf(delivery, "message"), JSON.stringify(outcome));
        const queued = sent({ status: "delivery_queued", delivered: false });
        const pending = "The previous reply is pending delivery.";
        const replay = async (id: string, input: unknown[]) => {
          const response = await respondOpenAi(fresh, input, {
            ...sending,
            client_metadata: { session_id: id },
          });
          expectNoTool(response);
          return outputText(response);
        };
        const submitted = [...history, delivery];
        expect(await replay("pending", [...submitted, queued])).toBe(pending);
        expect(await replay("late", [...submitted, queued, result])).toBe(pending);
        expect(
          await replay("sent", [...submitted, sent({ message: { id: "sent", text: mixed } })]),
        ).toBe("");
        expect(await replay("failed", [...submitted, sent({ ok: false })])).toBe(
          "The previous reply could not be delivered.",
        );
        expect(
          await replay("partial", [
            ...submitted,
            sent({ ok: false, deliveryStatus: "partial_failed", sentBeforeError: true }),
          ]),
        ).toBe(
          "The previous reply was partially delivered. Check the conversation before retrying.",
        );
        expect(await replay("backwards", [...history, queued, delivery])).not.toBe(pending);
        const unrelatedRead = { ...issuedRead, arguments: JSON.stringify({ path: "OTHER.md" }) };
        for (const [index, invalid] of [
          retryRead(result),
          retryRead(result, issuedRead),
          retryRead(unrelatedRead, result),
          retryRead(issuedRead, toolResult(proof.id, "Read code: cccccccc-3333")),
        ].entries()) {
          const skipped = await respondOpenAi(cold, invalid, {
            ...sending,
            client_metadata: { session_id: `invalid-replay-${index}` },
          });
          expectNoTool(skipped);
          expect(outputText(skipped)).toBe("");
          expect(await replay(`unlinked-${index}`, [...invalid, delivery, queued])).not.toBe(
            pending,
          );
        }
      } else {
        const unlinked = await respondOpenAi(
          cold,
          retained(mixed, firstReport, proof, quote(mixed)),
          sending,
        );
        expectNoTool(unlinked);
        expect(outputText(unlinked)).toBe("");
      }
      expectNoTool(
        await linked(
          `Handoff complete, previous read code \`${oldCode}\`, new read code \`${newCode}\`.`,
        ),
      );
      expectNoTool(
        await linked(
          `Handoff complete, previous read code ${oldCode}, and the reread returned ${newCode}.`,
        ),
      );
      const onlyId = retained(`${firstReport} Run ID: ${newCode}.`, firstReport);
      findToolCall(await respondOpenAi(server, onlyId, options), "read");
      const fieldOnly = retained(`Read code: ${oldCode}. Session: ${newCode}`, firstReport);
      findToolCall(await respondOpenAi(server, fieldOnly, options), "read");
      const traceOnly = retained(
        `Previous read code ${oldCode}. The trace ID was ${newCode}.`,
        firstReport,
      );
      findToolCall(await respondOpenAi(server, traceOnly, options), "read");
      const referenceOnly = retained(
        "Previous read code " + oldCode + " (reference " + newCode + ").",
        firstReport,
      );
      findToolCall(await respondOpenAi(server, referenceOnly, options), "read");
      const previousOnly = oldCode + " was the previous read code. ";
      findToolCall(
        await respondOpenAi(
          server,
          retained(previousOnly + "The trace reference was " + newCode + ".", firstReport),
          options,
        ),
        "read",
      );
      expectNoTool(await linked(previousOnly + "The file now contains " + newCode + "."));
      const restart =
        "[System] Your previous turn was interrupted. Continue the user's request from the transcript and any newer message. Reconcile pending actions before retrying; do not repeat completed work. Finish and verify the remaining work, or explain the blocker.";
      const report = firstReport + " (reference " + newCode + ")";
      const previous = "Read code: " + oldCode;
      const request =
        mode === "wire"
          ? userInputs(
              first,
              restart,
              toolResult("other", `Read code: ${newCode}`),
              toolResult("primary", previous),
              final(report),
              alternate,
            )
          : userInputs(
              project(
                "[user]\n" +
                  first +
                  "\n\n[user]\n" +
                  restart +
                  `\n\n[toolResult]\ntool result: other (read)\nRead code: ${newCode}` +
                  "\n\n[toolResult]\ntool result: primary (read)\n" +
                  previous +
                  "\n\n[assistant]\n" +
                  report,
                alternate,
              ),
            );
      const next = findToolCall(await respondOpenAi(server, request, options), "read");
      const fresh = toolResult(callIdOf(next, "read"), "Read code: cccccccc-3333");
      const reported = await openAiReply(server, [...request, next, fresh], options);
      expect(reported).toContain(oldCode);
      expect(reported).toContain("cccccccc-3333");
      expect(reported).not.toContain(newCode);
      const owned = findToolCall(await respondOpenAi(server, first, options), "read");
      const ownedId = callIdOf(owned, "read");
      const noise = "Read code: " + newCode;
      const reversed =
        mode === "wire"
          ? userInputs(
              first,
              toolResult(ownedId, previous),
              toolResult("other", noise),
              final(report),
              alternate,
            )
          : userInputs(
              project(
                `[user]\n${first}\n\n[toolResult]\ntool result: ${ownedId} (read)\n${previous}\n\n[toolResult]\ntool result: other (read)\n${noise}\n\n[assistant]\n${report}`,
                alternate,
              ),
            );
      const reread = findToolCall(await respondOpenAi(server, reversed, options), "read");
      const again = toolResult(callIdOf(reread, "read"), "Read code: cccccccc-3333");
      expect(await openAiReply(server, [...reversed, reread, again], options)).toBe(reported);
      const withRunId = `${primary} Run ID: ${newCode}.`;
      const runOnly = retained(withRunId);
      findToolCall(await respondOpenAi(server, runOnly, options), "read");
      const continued = retained(primary, `${primary} The trace ID was ${newCode}.`);
      const read = findToolCall(await respondOpenAi(server, continued, options), "read");
      const result = toolResult(callIdOf(read, "read"), "Read code: bbbbbbbb-2222");
      const continuedAnswer = await openAiReply(server, [...continued, read, result], options);
      expect(continuedAnswer).toContain("aaaaaaaa-1111");
      expect(continuedAnswer).toContain("bbbbbbbb-2222");
      expect(continuedAnswer).not.toContain(newCode);
    },
  );

  it.each(["commentary", "partial_answer", "final_answer", "projected final"])(
    "retries a pending model-switch read without code evidence from %s",
    async (phase) => {
      const server = await startMockServer();
      const options = { tools: [READ_TOOL], client_metadata: { session_id: "pending-read" } };
      const prompt = "Read QA_MODEL_SWITCH.md first.";
      const resume = "Continue after compaction.";
      const progress = "I'll check the file.";
      const pending =
        phase === "projected final"
          ? userInputs(project(`[user]\n${prompt}\n\n[assistant]\n${progress}`, resume))
          : userInputs(
              prompt,
              {
                role: "assistant",
                phase,
                content: phase === "final_answer" ? progress : "Read code: dddddddd-4444",
              },
              resume,
            );
      const call = findToolCall(await respondOpenAi(server, pending, options), "read");
      expect(callArgs(call)).toEqual({ path: "QA_MODEL_SWITCH.md" });
      const current = toolResult(callIdOf(call, "read"), "Read code: cccccccc-3333");
      const answer = await openAiReply(server, [...pending, call, current], options);
      expect(answer).toContain("cccccccc-3333");
      expect(answer).not.toContain("dddddddd-4444");
    },
  );

  it.each(["direct", "projected resume", "later resume", "earlier projection"])(
    "keeps prior reads bound to the model-switch request on %s",
    async (mode) => {
      const server = await startMockServer();
      const options = { tools: [READ_TOOL], client_metadata: { session_id: "projected-reads" } };
      const primary = "Read QA_MODEL_SWITCH.md first.";
      const first = findToolCall(await respondOpenAi(server, primary, options), "read");
      const previousText = "Read code: bbbbbbbb-2222";
      const previous = toolResult(callIdOf(first, "read"), previousText);
      const summary = await openAiReply(server, userInputs(primary, previous), options);
      expect(summary).toContain("bbbbbbbb-2222");
      const history = [
        "[user]\nRead `QA_KICKOFF_TASK.md` first.",
        `[user]\n${primary}`,
        `[toolResult]\ntool result: ${previous.call_id} (read)\n${previousText}`,
        `[assistant]\n${summary}`,
        "[toolResult]\ntool result: delayed (read)\nRead code: aaaaaaaa-1111",
        "[user]\nRead code: dddddddd-4444",
      ].join("\n\n");
      const followup = "Tool continuity check: reread `QA_MODEL_SWITCH.md` and give both codes.";
      const resume = "Continue after compaction.";
      const resumedHistory = `${history}\n\n[user]\n${followup}`;
      const prompt =
        mode === "projected resume" ? project(resumedHistory, resume) : project(history, followup);
      const turns = mode === "earlier projection" ? [project(history, resume), followup] : [prompt];
      const alternate = { ...options, model: "gpt-5.6-luna-alt" };
      const call = findToolCall(
        await respondOpenAi(server, userInputs(...turns), alternate),
        "read",
      );
      expect(callArgs(call)).toEqual({ path: "QA_MODEL_SWITCH.md" });
      const current = toolResult(callIdOf(call, "read"), "Read code: cccccccc-3333");
      const byResult = await openAiReply(server, [current], alternate);
      expect(byResult).toContain("model switch handoff confirmed");
      expect(byResult).toContain("bbbbbbbb-2222");
      expect(byResult).toContain("cccccccc-3333");
      if (mode === "projected resume") {
        const original = await openAiReply(server, [previous], options);
        expect(original).toContain("bbbbbbbb-2222");
        expect(original).not.toContain("handoff confirmed");
        expect(original).not.toContain("cccccccc-3333");
        for (const results of [
          [current, previous],
          [previous, current],
        ]) {
          const reorderedAnswer = await openAiReply(
            server,
            userInputs(prompt, ...results),
            alternate,
          );
          expect(reorderedAnswer).toBe(byResult);
        }
      }
      const projected = `${resumedHistory}\n\n[toolResult]\ntool result: late (read)\nRead code: eeeeeeee-5555`;
      const input =
        mode === "projected resume"
          ? userInputs(project(projected, resume), call, current)
          : mode === "later resume"
            ? userInputs(...turns, call, resume, current)
            : userInputs(...turns, call, current);
      const answer = await openAiReply(server, input, alternate);
      expect(answer).toContain("model switch handoff confirmed");
      expect(answer).toContain("bbbbbbbb-2222");
      expect(answer).toContain("cccccccc-3333");
      expect(answer).not.toContain("aaaaaaaa-1111");
      expect(answer).not.toContain("dddddddd-4444");
      expect(answer).not.toContain("eeeeeeee-5555");
    },
  );

  it("rereads the current model-switch turn before reporting continuity", async () => {
    const server = await startMockServer();

    const response = await streamResponse(
      server,
      userInputs(
        "Read QA_KICKOFF_TASK.md first.",
        makeToolOutput("QA mission: read source and docs first."),
        "Switch models now. Tool continuity check: reread QA_KICKOFF_TASK.md and mention the handoff in one short sentence.",
      ),
    );
    expect(await response.text()).toContain('"name":"read"');

    const followup =
      "Tool continuity check: reread QA_MODEL_SWITCH.md and include the previous read code.";
    const currentRead = makeToolOutput(
      "Read code: aaaaaaaa-2222\nQA mission: read source and docs.",
    );
    const resumed = await reply(
      server,
      userInputs(
        "Read QA_MODEL_SWITCH.md first.",
        makeToolOutput("Read code: aaaaaaaa-1111\nQA mission: read source and docs."),
        followup,
        currentRead,
      ),
      { model: "gpt-5.6-luna-alt" },
    );
    expect(resumed).toContain("model switch handoff confirmed");
    expect(resumed).toContain("aaaaaaaa-1111");
    expect(resumed).toContain("aaaaaaaa-2222");
    for (const [tool, output, expected] of [
      ["read", "Read code: aaaaaaaa-1111", true],
      ["dispatch_action", "Read code: aaaaaaaa-1111", true],
      ["message", "Read code: aaaaaaaa-1111", false],
      ["dispatch_action", '{"status":"completed","value":"Read code: aaaaaaaa-1111"}', false],
    ] as const) {
      const projected = await reply(
        server,
        userInputs(
          project(
            `[user]\nRead QA_MODEL_SWITCH.md first.\n\n[toolResult]\ntool result: saved (${tool})\n${output}`,
            followup,
          ),
          currentRead,
        ),
        {
          model: "gpt-5.6-luna-alt",
          client_metadata: { session_id: `recovered-${tool}-${expected}` },
        },
      );
      expect(projected).toContain("aaaaaaaa-2222");
      if (!expected) {
        expect(projected).not.toContain("aaaaaaaa-1111");
        expect(projected).not.toContain("handoff confirmed");
      } else {
        expect(projected).toContain("aaaaaaaa-1111");
        expect(projected).toContain("model switch handoff confirmed");
      }
    }
    const withoutHistory = await reply(server, userInputs(followup, currentRead));
    expect(withoutHistory).toContain("aaaaaaaa-2222");
    expect(withoutHistory).not.toContain("aaaaaaaa-1111");
    expect(withoutHistory).not.toContain("handoff confirmed");
  });

  it("returns the Codex remote-compaction-v2 response shape", async () => {
    const server = await startMockServer();

    const response = await streamResponse(
      server,
      userInputs("Retained context.", { type: "compaction_trigger" }),
    );

    const body = await response.text();
    expectIncludes(
      body,
      '"type":"response.output_item.done"',
      '"type":"compaction"',
      '"encrypted_content":"QA_MOCK_REMOTE_COMPACTION_SUMMARY"',
      '"type":"response.completed"',
    );
    expect(await getJson(server, "/debug/requests")).toEqual([]);
  });

  it("preserves already-native Anthropic tool IDs", () => {
    const events: StreamEvent[] = [
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", name: "read", call_id: "toolu_native_123", arguments: "{}" },
      },
    ];
    expect(adaptAnthropicToolCallIds(events)).toMatchObject([
      { item: { call_id: "toolu_native_123" } },
    ]);
  });
  it("uses native Codex custom exec, output arrays, and cell_id waits", async () => {
    const server = await startMockServer();
    const tools = NATIVE_CODE_MODE_TOOLS;
    const prompt = compactionPrompt;
    const execPayload = await respondOpenAi(server, prompt, { tools });
    const execCall = outputItem(execPayload);
    expect(execCall).toMatchObject({ type: "custom_tool_call", name: "exec" });
    const source = String(execCall.input);
    expectIncludes(source, "tools[target.name](targetArgs)", "text(JSON.stringify(value));");
    expectExcludes(source, "tools.callValue", "target.id");
    expect(source).not.toMatch(/ALL_TOOLS[^\n]*\.id/);
    expect(source).not.toContain("return value");

    const running = userInputs(prompt, execCall, {
      type: "custom_tool_call_output",
      call_id: callIdOf(execCall, "native-exec"),
      output: [
        textBlock("Script running with cell ID cell-write-1\nWall time 0.1 seconds\nOutput:\n"),
        textBlock("phase 1"),
      ],
    });
    const waitPayload = await respondOpenAi(server, running, { tools });
    const waitCall = findToolCall(waitPayload, "wait");
    expect(callArgs(waitCall)).toEqual({ cell_id: "cell-write-1" });

    const completed = toolResult(callIdOf(waitCall, "native-wait"), [
      textBlock("Script completed\nWall time: 0.1 seconds\nOutput:\n"),
      textBlock(completedResult({ changed: false })),
      textBlock(JSON.stringify(compactionWriteResult)),
    ]);
    expect(await openAiReply(server, [...running, waitCall, completed], { tools })).toBe(
      "Protocol note: replay unsafe after write.",
    );
  });

  it.each([
    {
      label: "status-only completion",
      output: "Script completed\nWall time 0.1 seconds\nOutput:\n",
    },
    {
      label: "quoted running header",
      output: JSON.stringify(
        "Script running with cell ID write-1\nWall time 0.1 seconds\nOutput:\n",
      ),
    },
    {
      label: "a malformed cell ID line",
      output: "Script running with cell ID write-1 extra\nWall time 0.1 seconds\nOutput:\n",
    },
    {
      label: "terminated header with canonical JSON",
      output: [
        textBlock("Script terminated\nWall time: 0.1 seconds\nOutput:\n"),
        textBlock(JSON.stringify(compactionWriteResult)),
      ],
    },
    {
      label: "completed header without JSON",
      output: [textBlock("Script completed\nWall time: 0.1 seconds\nOutput:\n")],
    },
  ])("rejects native Code Mode compaction evidence with $label", async ({ output }) => {
    const server = await startMockServer();
    const tools = NATIVE_CODE_MODE_TOOLS;
    const execPayload = await respondOpenAi(server, compactionPrompt, { tools });
    const execCall = outputItem(execPayload);
    const payload = await respondOpenAi(
      server,
      userInputs(compactionPrompt, execCall, {
        type: "custom_tool_call_output",
        call_id: callIdOf(execCall, "native-exec"),
        output,
      }),
      { tools },
    );

    expectNoTool(payload);
    expect(outputText(payload)).not.toBe("Protocol note: replay unsafe after write.");
  });

  it.each([
    ["snippet", "Read QA_KICKOFF_TASK.md first.", "fixture-accepted"],
    [
      "report",
      "Read the seeded docs and report worked, failed, blocked, and follow-up items.",
      "Read seeded QA material",
    ],
    [
      "sources",
      "Read QA_KICKOFF_TASK.md and summarize source and docs.",
      "Read all three seeded files",
    ],
  ] as const)(
    "keeps an answered read on a receipt-free Messages resume (%s)",
    async (_, prompt, expected) => {
      const server = await startMockServer();
      const tools = [
        {
          name: "read",
          input_schema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      ];
      const user = makeAnthropicUserText(prompt);
      const first = await anthropicJson(server, { tools, messages: [user] });
      const read = first.content.find((block) => block.type === "tool_use");
      expect(read?.name).toBe("read");
      const answer = await anthropicJson(server, {
        tools,
        messages: [
          user,
          { role: "assistant", content: first.content },
          anthropicResult(read?.id, "fixture-accepted"),
        ],
      });
      expect(answer.stop_reason).toBe("end_turn");
      expect(answer.content[0]?.text).toContain(expected);
      const retry = (content: unknown, request = "Continue after compaction.") =>
        anthropicJson(server, {
          tools,
          messages: [user, { role: "assistant", content }, makeAnthropicUserText(request)],
        });
      const resumed = await retry(answer.content);
      expect(resumed.stop_reason).toBe("end_turn");
      expect(resumed.content.some((block) => block.type === "tool_use")).toBe(false);
      expect((await retry("I'll check the file.")).stop_reason).toBe("tool_use");
      let current = await retry(answer.content, prompt);
      expect(current.stop_reason).toBe("tool_use");
      for (const flagged of [true, false]) {
        const call = current.content.find((block) => block.type === "tool_use");
        expect(call).toMatchObject({ name: "read", id: expect.any(String), input: read?.input });
        expect(call?.id).not.toBe(read?.id);
        const result = flagged
          ? makeAnthropicErrorToolResult(call?.id, "EACCES: permission denied")
          : anthropicResult(
              call?.id,
              JSON.stringify({ status: "error", tool: "read", error: "EACCES" }),
            );
        const denied = await anthropicJson(server, {
          tools,
          messages: [user, { role: "assistant", content: current.content }, result],
        });
        expect(denied.content[0]?.text).toBe(
          "File access denied (EACCES). Check read permissions and retry.",
        );
        current = await retry(denied.content);
        expect(current.content.find((block) => block.type === "tool_use")).toMatchObject({
          name: "read",
          input: read?.input,
        });
      }
    },
  );

  it.each(["wire", "projection"])("recognizes an unphased read receipt on %s", async (mode) => {
    const server = await startMockServer();
    const prompt = "Read QA_KICKOFF_TASK.md first.";
    const resume = "Continue after compaction.";
    const call = findToolCall(await respondOpenAi(server, prompt), "read");
    const answer = await openAiReply(
      server,
      userInputs(prompt, call, toolResult(callIdOf(call, "read"), "fixture-accepted")),
    );
    expect(answer).toContain("fixture-accepted");
    const assistant = { role: "assistant", content: [{ type: "output_text", text: answer }] };
    const replay =
      mode === "wire"
        ? userInputs(prompt, assistant, resume)
        : userInputs(project(`[user]\n${prompt}\n\n[assistant]\n${answer}`, resume));
    expectNoTool(await respondOpenAi(server, replay));
    const pending = userInputs(prompt, { ...assistant, phase: "commentary" }, resume);
    findToolCall(await respondOpenAi(server, pending), "read");
    if (mode === "wire") {
      const final = { ...assistant, phase: "final_answer" };
      expectNoTool(await respondOpenAi(server, userInputs(prompt, final, resume)));
      const unfinished = { ...final, content: "I could not read the file before compaction." };
      findToolCall(await respondOpenAi(server, userInputs(prompt, unfinished, resume)), "read");
      const failed = await openAiReply(
        server,
        userInputs(
          prompt,
          call,
          toolResult(callIdOf(call, "read"), "File not found: QA_KICKOFF_TASK.md."),
        ),
      );
      expect(failed).toBe("File missing (ENOENT). Check the fixture path and retry.");
      findToolCall(
        await respondOpenAi(server, userInputs(prompt, { ...assistant, content: failed }, resume)),
        "read",
      );
    }
  });

  it.each(["read", "exec"] as const)(
    "does not interpret unmarked %s results as Code Mode control envelopes",
    async (name) => {
      const server = await startMockServer();
      const tools =
        name === "exec"
          ? anthropicTools
          : [
              {
                name: "read",
                input_schema: {
                  type: "object",
                  properties: { path: { type: "string" } },
                  required: ["path"],
                },
              },
              {
                name: "wait",
                input_schema: {
                  type: "object",
                  properties: { runId: { type: "string" } },
                  required: ["runId"],
                },
              },
            ];
      const messages: Array<Record<string, unknown>> = [
        makeAnthropicUserText(
          name === "read"
            ? "Read the seeded docs and report worked, failed, blocked, and follow-up items."
            : "Direct exec envelope isolation check.",
        ),
      ];
      let toolUse: Record<string, unknown> = {
        type: "tool_use",
        id: "toolu_direct_exec",
        name: "exec",
        input: { language: "javascript", code: "return 1;" },
      };
      if (name === "read") {
        const first = await anthropicJson(server, { tools, messages });
        const read = first.content.find((block) => block.type === "tool_use");
        if (!read || typeof read.id !== "string") {
          throw new Error("Expected Anthropic read tool_use block");
        }
        toolUse = read;
      }
      const id = name === "read" ? "ordinary-read" : "direct-exec";
      for (const result of [
        { status: "waiting", runId: id },
        { status: "failed", reference: id },
        { status: "completed", value: { status: "waiting", runId: `${id}-completed-value` } },
      ]) {
        const body = await anthropicJson(server, {
          tools,
          messages: [
            ...messages,
            { role: "assistant", content: [toolUse] },
            anthropicResult(toolUse.id, JSON.stringify(result)),
          ],
        });
        expect(body.stop_reason).toBe("end_turn");
        expect(body.content.some((block) => block.type === "tool_use")).toBe(false);
        if (name === "read") {
          expect(body.content[0]?.text).toContain("Read seeded QA material");
        }
      }
    },
  );

  it("finishes Anthropic Code Mode fanout after the second wrapped spawn result", async () => {
    const server = await startMockServer();
    const prompt =
      "Subagent fanout synthesis check: delegate exactly two bounded subagents sequentially using sessions_spawn, not ACP.";
    const messages: Array<Record<string, unknown>> = [makeAnthropicUserText(prompt)];
    const request = () => anthropicJson(server, { tools: anthropicTools, messages });
    const completeExec = (body: AnthropicResponse, value: Record<string, unknown>) => {
      expect(body.stop_reason).toBe("tool_use");
      const toolUse = body.content.find((block) => block.type === "tool_use");
      if (!toolUse || typeof toolUse.id !== "string") {
        throw new Error("Expected Anthropic tool_use block");
      }
      expect(toolUse.name).toBe("exec");
      messages.push(
        { role: "assistant", content: [toolUse] },
        anthropicResult(toolUse.id, completedResult(value)),
      );
    };
    completeExec(await request(), { status: "accepted", childSessionKey: "alpha" });
    completeExec(await request(), { status: "accepted", childSessionKey: "beta" });
    for (const marker of ["ALPHA-OK", "BETA-OK"]) {
      completeExec(await request(), { status: "yielded" });
      messages.push(makeAnthropicUserText(`[Inter-session message]\n${marker}`));
    }

    const final = await request();
    expect(final.stop_reason).toBe("end_turn");
    expect(final.content.find((block) => block.type === "text")?.text).toBe(
      "subagent-1: ok\nsubagent-2: ok",
    );
  });

  it("preserves mixed-content Anthropic tool_result errors in debug snapshots", async () => {
    const server = await startMockServer();

    await expectAnthropicMessages(server, {
      messages: [
        anthropicCall("read", { path: "/missing" }, "toolu_mock_read_error"),
        {
          role: "user",
          content: [
            ...makeAnthropicErrorToolResult(
              "toolu_mock_read_error",
              "ENOENT: no such file or directory",
            ).content,
            { type: "text", text: "Report the read failure." },
          ],
        },
      ],
    });

    const debug = await readDebug(server);
    expectFields(debug, {
      toolOutputCallId: "toolu_mock_read_error",
      toolOutputStructuredError: true,
      toolOutput: "ENOENT: no such file or directory",
      prompt: "Report the read failure.",
    });
  });

  it("preserves whitespace Anthropic tool results without replay", async () => {
    const server = await startMockServer();
    const callId = "toolu_empty_patch";
    const body = await anthropicJson(server, {
      tools: [{ name: "apply_patch", input_schema: { type: "object", properties: {} } }],
      messages: [
        makeAnthropicUserText(
          "tool search qa check target=apply_patch. Call apply_patch exactly once and then summarize.",
        ),
        anthropicCall("apply_patch", {}, callId),
        anthropicResult(callId, "  "),
      ],
    });
    expect(body.stop_reason).toBe("end_turn");
    expect(body.content).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "tool_use" })]),
    );
    const debug = await readDebug(server);
    expect(debug.toolOutputCallId).toBe(callId);
    expect(debug.toolOutputStructuredError ?? false).toBe(false);
    expect(debug).not.toHaveProperty("plannedToolName");
  });

  it("replays one signed Anthropic thinking error for each independent scenario", async () => {
    const server = await startMockServer();
    const readCallIds: string[] = [];
    const stream = async (messages: unknown[]) => {
      const response = await expectAnthropicMessages(server, { stream: true, messages });
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      return response.text();
    };
    const readCall = async (prompt: string) => {
      const events = sseEvents(await stream([makeAnthropicUserText(prompt)]));
      const start = events.find(
        (event) =>
          event.type === "content_block_start" &&
          requireRecord(event.content_block, "content block").type === "tool_use",
      );
      const tool = requireRecord(start?.content_block, "read tool");
      expect(tool.name).toBe("read");
      expect(tool.input).toEqual({});
      expect(
        events.find((event) => event.type === "content_block_delta" && event.index === start?.index)
          ?.delta,
      ).toEqual({
        type: "input_json_delta",
        partial_json: JSON.stringify({ path: "QA_KICKOFF_TASK.md" }),
      });
      const id = tool.id;
      if (typeof id !== "string" || id.length === 0) {
        throw new Error("Expected an Anthropic read tool call ID");
      }
      readCallIds.push(id);
      return id;
    };
    const replay = (prompt: string, id: string) =>
      stream([
        makeAnthropicUserText(prompt),
        anthropicCall("read", { path: "QA_KICKOFF_TASK.md" }, id),
        anthropicResult(id, "QA kickoff task completed."),
      ]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const prompt = `${thinkingErrorPrompt} QA scenario run: direct-${attempt}`;
      const initial = await readCall(prompt);
      expectIncludes(
        await replay(prompt, initial),
        '"type":"thinking_delta"',
        '"type":"signature_delta"',
        '"signature":"qa_signed_thinking_block_91953"',
        "event: error",
        '"type":"api_error"',
      );
      const retry = await readCall(prompt);
      expect(retry).not.toBe(initial);
      const recovered = await replay(prompt, retry);
      expectIncludes(recovered, "event: message_stop", "ANTHROPIC-THINKING-ERROR-RECOVERED-OK");
      expect(recovered).not.toContain("event: error");
    }
    expect(new Set(readCallIds).size).toBe(4);
  });

  it.each([
    ["/v1/messages", true],
    ["/v1/responses", false],
  ] as const)("rejects malformed JSON without crashing on %s", async (path, anthropic) => {
    const server = await startMockServer();
    for (const rawBody of ["{bad", "[]"]) {
      const response = await fetch(`${server.baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as {
        type?: string;
        error: { type: string; message: string };
      };
      if (anthropic) {
        expect(body.type).toBe("error");
      }
      expect(body.error.type).toBe("invalid_request_error");
      expect(body.error.message).toContain("Malformed JSON body");
    }
    await fetchOk(`${server.baseUrl}/healthz`);
  });

  it.each([
    {
      kind: "reasoning-only",
      prompt: reasoningRecoveryPrompt,
      retry: reasoningRetry,
      expected: "REASONING-RECOVERED-OK",
    },
    {
      kind: "empty-response",
      prompt: emptyRecoveryPrompt,
      retry: settledContinuation,
      expected: "EMPTY-RECOVERED-OK",
    },
  ])(
    "scripts $kind recovery after a replay-safe read",
    async ({ kind, prompt, retry, expected }) => {
      const server = await startMockServer();
      const toolPlan = await readOpenAiPromptResponseText(server, prompt);
      expectIncludes(toolPlan, '"name":"read"', "QA_KICKOFF_TASK.md");
      const output = makeToolOutput(
        "QA mission: Understand this OpenClaw repo from source + docs before acting.",
      );
      const first = await respondOpenAi(server, userInputs(prompt, output));
      if (kind === "reasoning-only") {
        const reasoningOutput = outputItem(first);
        expectFields(reasoningOutput, { type: "reasoning", id: "rs_mock_reasoning_recovery" });
        const summary = requireArray(reasoningOutput.summary, "reasoning summary");
        expect(String(requireRecord(summary[0], "reasoning summary 0").text)).toContain(
          "Need visible answer",
        );
      } else {
        expect(outputContentItem(first)).toMatchObject({ type: "output_text", text: "" });
        expect(outputText(first)).toBe("");
      }
      expect(await openAiReply(server, userInputs(prompt, retry, output))).toBe(expected);
    },
  );

  it("scripts mixed reasoning-plus-blank output for the primary fallback model", async () => {
    const primary = await respondOpenAi(
      await startMockServer(),
      "Mixed reasoning blank fallback QA check: recover through the alternate model.",
      { model: "mock-empty-primary" },
    );
    expect(outputItems(primary).map((item) => item.type)).toEqual(["reasoning", "message"]);
    expect(outputText(primary, 1)).toBe(" ");
  });

  it("scripts the GPT-5.6 Luna thinking visibility switch prompts", async () => {
    const server = await startMockServer();
    const offPayload = await respondOpenAi(server, thinkingOffPrompt);
    expect(outputItems(offPayload).map((item) => item.type)).toEqual(["message"]);

    const maxPayload = await respondOpenAi(server, thinkingMaxPrompt);
    expect(outputItems(maxPayload).map((item) => item.type)).toEqual(["reasoning", "message"]);
  });

  it("keeps the reasoning-only side-effect path ready for no-auto-retry QA coverage", async () => {
    const server = await startMockServer();

    const toolPlan = await readOpenAiPromptResponseText(server, reasoningWritePrompt);
    expectIncludes(toolPlan, '"name":"write"', "reasoning-only-side-effect.txt");

    const sideEffectPayload = await respondOpenAi(
      server,
      userInputs(
        reasoningWritePrompt,
        makeToolOutput("Successfully wrote 28 bytes to reasoning-only-side-effect.txt."),
      ),
    );
    const sideEffectOutput = outputItem(sideEffectPayload);
    expectFields(sideEffectOutput, { type: "reasoning", id: "rs_mock_reasoning_side_effect" });
  });

  it("scripts settled continuation after a side-effecting write with settled exhaustion", async () => {
    const server = await startMockServer();
    const history = await completeSideEffectScenario(server);
    const recovery = makeUserInput(emptyWriteRecoveryPrompt);
    const continuation = makeUserInput(settledContinuation);
    const output = makeToolOutput(
      "Successfully wrote 27 bytes to qa-empty-response-side-effect.txt",
    );
    await expect(streamOpenAiText(server, [...history, recovery])).resolves.toContain(
      '"name":"write"',
    );
    const read = (...input: Parameters<typeof userInputs>) =>
      openAiReply(server, userInputs(...input));
    await expect(read(...history, recovery, output)).resolves.toBe("");
    await expect(read(...history, recovery, continuation, output)).resolves.toBe(
      "TELEGRAM-EMPTY-WRITE-RECOVERED-OK",
    );
    await expect(read(...history, recovery, continuation)).resolves.toBe(
      "TELEGRAM-EMPTY-WRITE-RECOVERED-OK",
    );
    await expect(
      read(
        [
          "Empty response after write recovery QA check: write once, then respond with exact marker: `CRON-EMPTY-WRITE-RECOVERED-OK`.",
          "This is an unattended scheduled run. If nothing needs doing, reply exactly HEARTBEAT_OK.",
        ].join("\n\n"),
        `${settledContinuation}\nRead HEARTBEAT.md if it exists.`,
        output,
      ),
    ).resolves.toBe("CRON-EMPTY-WRITE-RECOVERED-OK");
    await expect(
      read(recovery, continuation, output, "Read HEARTBEAT.md if it exists."),
    ).resolves.toBe("HEARTBEAT_OK");
  });

  it("does not poll a failed pending missing-file read or wait", async () => {
    const server = await startMockServer();
    const prompt =
      "Failed tool terminal recovery QA check: read the missing file, then respond with exact marker: READ-DONE.";
    const messages = [makeAnthropicUserText(prompt)];
    const request = (...extra: unknown[]) =>
      anthropicJson(server, { tools: anthropicTools, messages: [...messages, ...extra] });
    const pending = { status: "waiting", runId: "reading" };
    const exec = (await request()).content.find((block) => block.type === "tool_use");
    expect(exec?.name).toBe("exec");
    const read = { role: "assistant", content: [exec] };
    const receipt = anthropicResult(exec?.id, JSON.stringify(pending));
    const wait = (await request(read, receipt)).content.find((block) => block.type === "tool_use");
    expect(wait).toMatchObject({ name: "wait", input: { runId: pending.runId } });
    expect((await request(read, receipt)).content).toContainEqual(wait);
    for (const [call, history] of [
      [exec, [read]],
      [wait, [read, receipt, { role: "assistant", content: [wait] }]],
    ] as const) {
      for (const failure of [
        makeAnthropicErrorToolResult(call?.id, JSON.stringify(pending)),
        anthropicResult(call?.id, JSON.stringify({ ...pending, isError: false, is_error: true })),
      ]) {
        const body = await request(...history, failure);
        expect(body.stop_reason).toBe("end_turn");
        expect(body.content.some((block) => block.type === "tool_use")).toBe(false);
        expect(JSON.stringify(body.content)).not.toContain("READ-DONE");
      }
    }
  });

  it("reports a failed Code Mode read honestly through ordinary continuation", async () => {
    const server = await startMockServer();
    const prompt =
      "Failed tool terminal recovery QA check: read the missing file, then respond with exact marker: `QA-FAILED-TOOL-FINALIZED-OK`.";

    const toolPlan = await postStream(server, prompt, {
      model: "gpt-5.6-luna",
      tools: CODE_MODE_TOOLS,
    });
    const plannedResponse = await toolPlan.text();
    expectIncludes(plannedResponse, '"name":"exec"', "qa-failed-terminal-missing-file.txt");
    const plannedRequest = requireRecord(
      await (await fetch(`${server.baseUrl}/debug/last-request`)).json(),
      "failed terminal tool plan",
    );
    expectFields(plannedRequest, { plannedToolName: "read", plannedWireToolName: "exec" });

    const failedToolOutput = toolResult(
      String(plannedRequest.plannedToolCallId),
      JSON.stringify({ status: "failed", error: "ENOENT: qa-failed-terminal-missing-file.txt" }),
    );
    expect(
      await reply(server, userInputs(prompt, failedToolOutput), {
        model: "gpt-5.6-luna",
        tools: CODE_MODE_TOOLS,
      }),
    ).toBe("The requested file could not be read: ENOENT. QA-FAILED-TOOL-FINALIZED-OK");

    expect(
      await reply(
        server,
        userInputs(prompt, toolResult(String(plannedRequest.plannedToolCallId), "file contents")),
        { model: "gpt-5.6-luna", tools: CODE_MODE_TOOLS },
      ),
    ).toBe("BUG-TOOL-DID-NOT-FAIL");
  });
  it("pins provider-specific plans for parity scenarios", async () => {
    const sourcePrompt =
      "Read the seeded docs and source plan, then report grouped into Worked, Failed, Blocked, and Follow-up.";
    const handoffPrompt =
      "Delegate one bounded QA task to a subagent. Wait for the subagent to finish.";
    for (const prompt of [sourcePrompt, handoffPrompt, fanoutPrompt]) {
      for (const [provider, modelId, location, path] of [
        ["openai", "gpt-5.6-luna", "workspace", "repo/qa/scenarios/index.yaml"],
        ["anthropic", "claude-opus-4-8", "docs fixture", "repo/contributing/help/testing.md"],
      ]) {
        const response = await respond(await startMockServer(), userInputs(prompt), {
          model: prompt === handoffPrompt ? modelId : `${provider}/${modelId}`,
          ...(prompt === sourcePrompt ? {} : { tools: [SESSIONS_SPAWN_TOOL] }),
        });
        const args = responseArgs(response);
        if (prompt === sourcePrompt) {
          expect(args).toEqual({ path });
        } else {
          expect(args).toMatchObject(
            prompt === handoffPrompt
              ? {
                  label: "qa-sidecar",
                  task: `Inspect the QA ${location} and return one concise protocol note.`,
                }
              : {
                  label: "qa-fanout-alpha",
                  task: `Fanout worker alpha: inspect the QA ${location} and finish with exactly ALPHA-OK.`,
                },
          );
        }
      }
    }
  });
  function expectTextOnly(response: unknown, text: string) {
    expect(outputText(response)).toBe(text);
    expectNoTool(response);
  }

  it("keeps forbidden sends empty through finalization", async () => {
    const server = await startMockServer();
    const sessionKey = "agent:orion:main";
    const marker = "QA-A2A-DENIED-OK";
    const kickoff = makeUserInput(
      `qa a2a message-tool mirror check. sessionKey="${sessionKey}". exact marker: \`${marker}\``,
    );
    const tools = [{ type: "function", name: "sessions_send" }];
    const request = (input: unknown[], surface = tools) =>
      respondOpenAi(server, input, { tools: surface });
    const plan = await request([kickoff]);
    const call = findToolCall(plan, "sessions_send");
    const args = responseArgs(plan);
    expect(args).toMatchObject({ sessionKey, timeoutSeconds: 0 });
    expectIncludes(String(args.message), "qa group visible reply tool check", marker);
    const input = [
      kickoff,
      call,
      toolResult(
        callIdOf(call, "call_a2a"),
        JSON.stringify({
          status: "forbidden",
          error:
            "Agent-to-agent messaging is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent sends.",
        }),
      ),
    ];
    const response = await request(input);
    expectTextOnly(response, "");
    expectTextOnly(
      await request(
        [
          ...input,
          ...outputItems(response),
          makeUserInput(
            `${settledContinuation} Report unresolved tool failures and avoid claiming success for the work they block. If a retry confirms success, report that result.`,
          ),
        ],
        [],
      ),
      "",
    );
    const target = await request(
      userInputs(
        kickoff,
        `qa group visible reply tool check. Use the visible room reply path. exact marker: \`${marker}\``,
      ),
      [...tools, { type: "function", name: "message" }],
    );
    expect(outputItem(target)).toMatchObject({ type: "function_call", name: "message" });
    expect(responseArgs(target)).toMatchObject({ action: "send", message: marker });
  });
  it.each([
    { prompt: "Telegram unsent failure QA check.", partialText: "" },
    {
      prompt: "Telegram visible partial failure QA check.",
      partialText: "TELEGRAM-VISIBLE-PARTIAL-BEFORE-FAILURE",
    },
  ])("preserves Anthropic streaming failure for $prompt", async ({ prompt, partialText }) => {
    const response = await postJson(await startMockServer(), "/v1/messages", {
      model: "qa-model",
      max_tokens: 256,
      stream: true,
      messages: [{ role: "user", content: prompt }],
    });
    const body = await response.text();
    const expectedError = { type: "api_error", message: expect.any(String) };
    expect(response.status).toBe(200);
    const events = body
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));
    expect(events.at(-1)).toMatchObject({ type: "error", error: expectedError });
    expectExcludes(body, "event: message_stop", '"stop_reason":"end_turn"');
    expect(
      events
        .filter((event) => event.type === "content_block_delta")
        .map((event) => event.delta.text)
        .join(""),
    ).toBe(partialText);
  });

  it("keeps cursor reads correct when retained debug requests rotate", async () => {
    const server = await startMockServer();
    const limit = 2_000;
    const requests = (suffix = "") => fetch(`${server.baseUrl}/debug/requests${suffix}`);
    const cursor = async () =>
      readQaMockRequestCursor(await getJson(server, "/debug/request-cursor"));
    const send = (index: number) => respondOpenAi(server, `cursor request ${index}`);
    expect(await cursor()).toBe(0);
    const options = { tools: CODE_MODE_TOOLS, client_metadata: { session_id: "rotated-write" } };
    const exec = findToolCall(await respondOpenAi(server, compactionPrompt, options), "exec");
    const id = callIdOf(exec, "exec");
    await send(1);
    const pending = toolResult(id, JSON.stringify({ status: "waiting", runId: "rotated" }));
    const [firstReply, retryReply] = await Promise.all([
      respondOpenAi(server, [pending], options),
      respondOpenAi(server, [pending], options),
    ]);
    const wait = findToolCall(firstReply, "wait");
    expect(findToolCall(retryReply, "wait")).toEqual(wait);
    const yieldOptions = {
      tools: [SESSIONS_YIELD_TOOL],
      client_metadata: { session_id: "rotated-yield" },
    };
    const prompt = "Subagent self yield QA worker.";
    const kickoff = async () =>
      findToolCall(await respond(server, prompt, yieldOptions), "sessions_yield");
    const previous = await kickoff();
    const current = await kickoff();
    const ordinary = [];
    for (const [name, instruction] of ordinaryWaitPrompts) {
      for (const retired of [true, false]) {
        const opts = {
          tools: CODE_MODE_TOOLS,
          client_metadata: { session_id: `rotated-${name}-${retired}` },
        };
        const root = findToolCall(await respondOpenAi(server, instruction, opts), "exec");
        const receipt = { ...pending, call_id: callIdOf(root, "exec") };
        const history = userInputs(instruction, root, receipt);
        if (retired) {
          findToolCall(await respondOpenAi(server, history, opts), "wait");
          expect(await openAiReply(server, ferryPrompt, opts)).toBe("FERRY-OK");
        }
        ordinary.push({ instruction, history, receipt, opts, retired });
      }
    }
    const issued = await cursor();
    for (let start = issued; start < limit; start += 32) {
      const batch = await Promise.allSettled(
        Array.from({ length: Math.min(32, limit - start) }, (_, offset) => send(start + offset)),
      );
      for (const result of batch) {
        if (result.status === "rejected") {
          throw result.reason;
        }
      }
    }
    expect(await cursor()).toBe(limit);
    await respondOpenAi(server, "cursor request overflow");
    const retained = requireArray(await (await requests()).json(), "retained requests");
    expect(retained).toHaveLength(limit);
    expect(retained[0]).toMatchObject({
      cursor: 2,
      allInputText: expect.stringContaining("cursor request 1"),
    });
    expect(retained.at(-1)).toMatchObject({
      cursor: limit + 1,
      allInputText: expect.stringContaining("cursor request overflow"),
    });
    expect(await (await requests(`?after=${limit}`)).json()).toMatchObject([
      { prompt: expect.stringContaining("overflow") },
    ]);
    for (const [after, code, error] of [
      [
        0,
        409,
        { error: "request cursor expired", after: 0, oldestCursor: 2, latestCursor: limit + 1 },
      ],
      [
        limit + 2,
        409,
        {
          error: "request cursor is ahead of the latest recorded request",
          after: limit + 2,
          latestCursor: limit + 1,
        },
      ],
      [1.5, 400, { error: "after must be a non-negative safe integer" }],
    ] as const) {
      const response = await requests(`?after=${after}`);
      expect(response.status).toBe(code);
      expect(await response.json()).toEqual(error);
    }
    await send(limit + 1);
    await send(limit + 2);
    const receipt = JSON.stringify(compactionWriteResult);
    const result = toolResult(id, receipt);
    await send(limit + 3);
    await send(limit + 4);
    await send(limit + 5);
    const done = (call: Record<string, unknown>) =>
      toolResult(callIdOf(call, "yield"), '{"status":"nothing_pending"}');
    const stale = userInputs(prompt, previous, done(previous));
    findToolCall(await respond(server, stale, yieldOptions), "sessions_yield");
    expectNoTool(await respond(server, userInputs(prompt, done(current)), yieldOptions));

    for (let i = (await cursor()) - limit; i < issued; i++) {
      await send(limit + i);
    }
    for (const { instruction, history, receipt: initial, opts, retired } of ordinary) {
      if (!retired) {
        const first = findToolCall(await respondOpenAi(server, history, opts), "wait");
        const poll = { ...initial, call_id: callIdOf(first, "wait") };
        const wrong = { ...poll, output: JSON.stringify({ status: "waiting", runId: "other" }) };
        expectNoTool(await respondOpenAi(server, [wrong], opts));
        findToolCall(await respondOpenAi(server, [poll], opts), "wait");
        const next = findToolCall(await respondOpenAi(server, instruction, opts), "exec");
        expect(callIdOf(next, "exec")).not.toBe(initial.call_id);
        expectNoTool(await respondOpenAi(server, [poll], opts));
      }
      expectNoTool(await respondOpenAi(server, history, opts));
    }
    expect(findToolCall(await respondOpenAi(server, [pending], options), "wait")).toEqual(wait);
    const resumed = toolResult(callIdOf(wait, "wait"), receipt);
    const second = { ...resumed, call_id: `${resumed.call_id}|${String(wait.id)}` };
    for (const input of [
      [resumed],
      [second],
      [result],
      [resumed, second],
      [second, resumed],
      userInputs(compactionPrompt, exec, result),
    ]) {
      expect(await openAiReply(server, input, options)).toBe(
        "Protocol note: replay unsafe after write.",
      );
    }
  });
  it("rejects an oversized upload without taking down the provider", async () => {
    const server = await startMockServer();
    const result = await postRawWebhook({
      url: `${server.baseUrl}/v1/responses`,
      body: "{}",
      contentLength: 16 * 1024 * 1024 + 1,
      headers: { "content-type": "application/json" },
    });
    expect(result.statusLine).toBe("HTTP/1.1 413 Payload Too Large");
    expect(JSON.parse(result.body)).toEqual({ error: "Payload too large" });
    expect(result.closedByServer).toBe(true);
    expect(await getJson(server, "/healthz")).toEqual({ ok: true, status: "live" });
  });
  it("fences completed tools with an empty user message after continuation", async () => {
    const laterInput = [
      { role: "user", content: "Continue." },
      { role: "user", content: [] },
    ];
    const requestKind = "agent-initial";

    const server = await startMockServer();
    await respondOpenAi(
      server,
      [
        makeUserInput("Tool progress QA check: read `QA.md` before answering."),
        {
          type: "function_call",
          id: "fc_fixture",
          call_id: "fixture_call",
          name: "read",
          arguments: '{"path":"QA.md"}',
        },
        { type: "function_call_output", call_id: "fixture_call", output: "fixture result" },
        ...laterInput,
      ],
      { model: "qa-model" },
    );
    const snapshot = await getJson(server, "/debug/last-request");
    expect(snapshot).toMatchObject({ requestKind });
    if (requestKind === "agent-initial") {
      expect(snapshot).not.toHaveProperty("plannedToolName");
    }
  });
  it("requires both WhatsApp batched markers in the current turn without leaking prior batches", async () => {
    const server = await startMockServer();
    const first =
      "First batched WhatsApp QA message WHATSAPP_QA_BATCHED_FIRST_TEST. " +
      "Wait for the next message before replying.";
    const second =
      "Second batched WhatsApp QA message. Reply with only this exact marker: " +
      "WHATSAPP_QA_BATCHED_FINAL_TEST only if the first and second messages appear " +
      "together in this single inbound message.";
    const combined = `${first}\n${second}`;
    for (const { input, expected } of [
      { input: [second], expected: "WHATSAPP_QA_BATCHED_MISSING_CONTEXT_TEST" },
      { input: [first, second], expected: "WHATSAPP_QA_BATCHED_MISSING_CONTEXT_TEST" },
      {
        input: [
          `<conversation_context>\n[user]\n${first}\n</conversation_context>\n\nCurrent user request:\n${second}`,
        ],
        expected: "WHATSAPP_QA_BATCHED_MISSING_CONTEXT_TEST",
      },
      { input: [combined], expected: "WHATSAPP_QA_BATCHED_FINAL_TEST" },
      {
        input: [combined, "Reply with only this exact marker: FRESH_TURN"],
        expected: "FRESH_TURN",
      },
      {
        input: [combined, second.replaceAll("_TEST", "_NEXT")],
        expected: "WHATSAPP_QA_BATCHED_MISSING_CONTEXT_NEXT",
      },
    ]) {
      expect(await reply(server, input.map(makeUserInput)), input.join(" | ")).toBe(expected);
    }
  });
});
