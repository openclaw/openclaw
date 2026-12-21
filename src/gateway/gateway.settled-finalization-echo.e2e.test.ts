import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { writeOpenAiResponsesSse } from "../../test/helpers/openai-responses-sse.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import type { AgentWaitResult } from "../agents/run-wait.types.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

type TextBlock = { type?: string; text?: string };
type HistoryMessage = { role?: string; content?: string | TextBlock[] };
type EchoMode = "echo-then-answer" | "two-echoes";

function extractInputItemText(content: string | Array<{ text?: string }> | undefined): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
  }
  return "";
}

function extractLastUserInputText(requestBody: string): string {
  const parsed = JSON.parse(requestBody) as {
    input?: Array<{ role?: string; content?: string | Array<{ text?: string }> }>;
  };
  for (let i = (parsed.input?.length ?? 0) - 1; i >= 0; i -= 1) {
    const item = parsed.input?.[i];
    if (item?.role !== "user") {
      continue;
    }
    const text = extractInputItemText(item.content);
    if (text) {
      return text;
    }
  }
  throw new Error(`Missing user input text in request: ${requestBody}`);
}

function extractAssistantInputTexts(requestBody: string): string[] {
  const parsed = JSON.parse(requestBody) as {
    input?: Array<{ role?: string; content?: string | Array<{ text?: string }> }>;
  };
  return (parsed.input ?? [])
    .filter((item) => item?.role === "assistant")
    .map((item) => extractInputItemText(item.content))
    .filter((text) => text.length > 0);
}

function writeStreamedChunks(
  response: ServerResponse,
  params: { text: string; messageId: string; responseId: string; chunks?: number },
): void {
  const chunkCount = params.chunks ?? 4;
  const chunkSize = Math.max(1, Math.ceil(params.text.length / chunkCount));
  const deltas: string[] = [];
  for (let i = 0; i < params.text.length; i += chunkSize) {
    deltas.push(params.text.slice(i, i + chunkSize));
  }
  const message = {
    type: "message",
    id: params.messageId,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: params.text, annotations: [] }],
  };
  writeOpenAiResponsesSse(response, [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...message, status: "in_progress", content: [] },
    },
    ...deltas.map((delta) => ({
      type: "response.output_text.delta",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      delta,
    })),
    {
      type: "response.output_text.done",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      text: params.text,
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        id: params.responseId,
        status: "completed",
        output: [message],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]);
}

function writeEmptyStop(response: ServerResponse, responseId: string): void {
  writeOpenAiResponsesSse(response, [
    {
      type: "response.completed",
      response: {
        id: responseId,
        status: "completed",
        output: [],
        usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
      },
    },
  ]);
}

function messageText(message: HistoryMessage | undefined): string {
  if (!message) {
    return "";
  }
  if (typeof message.content === "string") {
    return message.content;
  }
  return (message.content ?? [])
    .flatMap((block) => (typeof block.text === "string" ? [block.text] : []))
    .join("");
}

async function runEchoGatewayScenario(params: {
  stateName: string;
  mode: EchoMode;
  answer: string;
}) {
  let step = 0;
  const turnBodies: string[] = [];
  const echoedPayloads: string[] = [];
  let pending:
    | {
        runId: string;
        agentEvents: Array<Record<string, unknown>>;
        chatEvents: Array<Record<string, unknown>>;
        terminal: Deferred<Record<string, unknown>>;
      }
    | undefined;

  return await withOpenClawTestState(kernelGatewayTestStateOptions(params.stateName), async () => {
    const fixture = createChatFixture(params.stateName, {
      configure: (config) => ({
        ...config,
        plugins: { slots: { memory: "none" } },
        tools: {
          profile: "coding",
          codeMode: false,
          toolSearch: false,
          exec: { host: "gateway", security: "full", ask: "off" },
        },
        cron: { enabled: false, triggers: { enabled: false } },
      }),
      onEvent: (event) => {
        const turn = pending;
        if (!turn) {
          return;
        }
        const payload = asOptionalRecord(event.payload);
        if (!payload || payload.runId !== turn.runId) {
          return;
        }
        if (event.event === "agent") {
          turn.agentEvents.push(payload);
          return;
        }
        if (event.event === "chat") {
          turn.chatEvents.push(payload);
          if (
            payload.state === "final" ||
            payload.state === "error" ||
            payload.state === "aborted"
          ) {
            turn.terminal.resolve(payload);
          }
        }
      },
      respond: async (body, _sessionId, response) => {
        if (body.includes("conversationLabelSource")) {
          return "Settled echo proof";
        }
        step += 1;
        turnBodies.push(body);
        if (step === 1) {
          writeToolCall(response, "exec", { command: "echo settled-ok" });
          return undefined;
        }
        if (step === 2) {
          writeEmptyStop(response, `resp_empty_${randomUUID()}`);
          return undefined;
        }
        if (step === 3 || (step === 4 && params.mode === "two-echoes")) {
          const echoed = extractLastUserInputText(body);
          echoedPayloads.push(echoed);
          writeStreamedChunks(response, {
            text: echoed,
            messageId: `msg_echo_${step}_${randomUUID()}`,
            responseId: `resp_echo_${step}_${randomUUID()}`,
            chunks: 4,
          });
          return undefined;
        }
        writeStreamedChunks(response, {
          text: params.answer,
          messageId: `msg_answer_${randomUUID()}`,
          responseId: `resp_answer_${randomUUID()}`,
          chunks: 2,
        });
        return undefined;
      },
    });

    return await runQaGatewayFixture(
      async () => {
        await fixture.start();
        const { key: sessionKey } = await fixture.client.request<{ key: string }>(
          "sessions.create",
          { agentId: "main" },
        );
        const runId = randomUUID();
        const agentEvents: Array<Record<string, unknown>> = [];
        const chatEvents: Array<Record<string, unknown>> = [];
        const terminal = createDeferredCore<Record<string, unknown>>();
        pending = { runId, agentEvents, chatEvents, terminal };
        try {
          const accepted = await fixture.client.request<{ runId: string; status: string }>(
            "chat.send",
            {
              sessionKey,
              message: "Run echo settled-ok and report the output.",
              deliver: false,
              idempotencyKey: runId,
            },
          );
          expect(accepted).toMatchObject({ runId, status: "started" });
          const [finalChat, waitResult] = await Promise.all([
            terminal.promise,
            fixture.client.request<AgentWaitResult>(
              "agent.wait",
              { runId, timeoutMs: 30_000 },
              { timeoutMs: 35_000 },
            ),
          ]);
          const history = await fixture.client.request<{ messages: HistoryMessage[] }>(
            "chat.history",
            { sessionKey },
          );
          expect(fixture.errors).toEqual([]);
          return {
            turnBodies,
            echoedPayloads,
            agentEvents,
            chatEvents,
            finalChat,
            waitResult,
            history,
          };
        } finally {
          pending = undefined;
        }
      },
      () => fixture.close(),
    );
  });
}

it(
  "holds streamed echo previews, omits echoed text from final chat, and delivers clean history",
  { timeout: 90_000 },
  async () => {
    const answer = "Settled echo recovery answer: command printed settled-ok.";
    const result = await runEchoGatewayScenario({
      stateName: "settled-finalization-echo-answer",
      mode: "echo-then-answer",
      answer,
    });

    expect(result.turnBodies).toHaveLength(4);
    expect(result.echoedPayloads).toHaveLength(1);
    const echoed = result.echoedPayloads[0]!;
    expect(
      extractAssistantInputTexts(result.turnBodies[3]!).some((text) => text.includes(echoed)),
    ).toBe(false);

    const leakedAgentEvents = result.agentEvents.filter(
      (payload) =>
        payload.stream === "assistant" && JSON.stringify(payload.data ?? "").includes(echoed),
    );
    expect(leakedAgentEvents).toEqual([]);

    const leakedChatDeltas = result.chatEvents.filter(
      (payload) => payload.state === "delta" && JSON.stringify(payload).includes(echoed),
    );
    expect(leakedChatDeltas).toEqual([]);

    expect(result.finalChat.state).toBe("final");
    expect(messageText(result.finalChat.message as HistoryMessage | undefined)).toBe(answer);
    expect(result.waitResult.status).toBe("ok");
    if (result.waitResult.terminalReply) {
      expect(result.waitResult.terminalReply).toMatchObject({
        disposition: "visible",
        text: answer,
      });
    }

    expect(result.history.messages.some((msg) => messageText(msg).includes(echoed))).toBe(false);
    const lastAssistant = result.history.messages.findLast((msg) => msg.role === "assistant");
    expect(messageText(lastAssistant)).toBe(answer);
  },
);

it(
  "surfaces an incomplete error without streaming or persisting either consecutive echo",
  { timeout: 90_000 },
  async () => {
    const result = await runEchoGatewayScenario({
      stateName: "settled-finalization-two-echoes",
      mode: "two-echoes",
      answer: "unused",
    });

    expect(result.turnBodies).toHaveLength(4);
    expect(result.echoedPayloads).toHaveLength(2);
    expect(
      extractAssistantInputTexts(result.turnBodies[3]!).some((text) =>
        text.includes(result.echoedPayloads[0]!),
      ),
    ).toBe(false);

    for (const echoed of result.echoedPayloads) {
      expect(
        result.agentEvents.filter(
          (payload) =>
            payload.stream === "assistant" && JSON.stringify(payload.data ?? "").includes(echoed),
        ),
      ).toEqual([]);
      expect(
        result.chatEvents.filter(
          (payload) => payload.state === "delta" && JSON.stringify(payload).includes(echoed),
        ),
      ).toEqual([]);
    }

    expect(result.finalChat.state).toBe("error");
    expect(result.waitResult.status).toBe("error");
    expect(JSON.stringify(result.finalChat)).not.toContain(result.echoedPayloads[0]!);
    expect(JSON.stringify(result.finalChat)).not.toContain(result.echoedPayloads[1]!);

    for (const echoed of result.echoedPayloads) {
      expect(result.history.messages.some((msg) => messageText(msg).includes(echoed))).toBe(false);
    }
  },
);
