import assert from "node:assert/strict";
import type { Context } from "@openclaw/llm-core";
import { stableStringify } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import {
  assertStableProviderPrefix,
  omitResponsesReplayEnvelopes,
  snapshotProviderPrefix,
} from "../../../../scripts/e2e/lib/anthropic-cache/prefix-stability.mts";
import { sanitizeTranscriptMessage } from "../../../../src/agents/transcript-sanitize.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { writerState } from "../provider-state.test-support.js";
import { cleanupSessionResources } from "../session-resources.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import { PersistentResponsesTurn } from "./openai-responses-continuation.js";
import type { OpenAIResponsesOptions } from "./openai-responses-contracts.js";
import {
  createModel,
  outputMessage,
  requestBody,
  sseResponse,
} from "./openai-responses-prompt-observer.test-support.js";
import { createOpenAIResponsesAssistantOutput } from "./openai-responses-replay-messages-internal.js";
import { processResponsesStream } from "./openai-responses-stream-internal.js";
import {
  completedResponse,
  outputItem,
  userMessage,
  wireCall,
} from "./openai-stream-cases.test-support.js";

const model = createModel({
  compat: { supportsResponsesContinuation: true },
});

function reasoningItem(id: string, encrypted_content: string | null | undefined) {
  return { type: "reasoning", id, summary: [], content: [], encrypted_content };
}

function callItem(id: string, args = {}) {
  return { ...wireCall(id, "cache_probe", JSON.stringify(args)), async: true };
}

function thinking(id: string, encrypted_content: string | null | undefined) {
  const signature = { id, type: "reasoning", summary: [], content: [], encrypted_content };
  return { type: "thinking", thinking: "", thinkingSignature: JSON.stringify(signature) };
}

it.each([true, false])(
  "switches existing history to Persistent before the new user input (stored: %s)",
  async (stored) => {
    const sessionId = "persistent-transition";
    const deadline = {
      type: "reasoning_deadline",
      id: "rd_switch",
      deadline: "2026-12-12T12:00:00Z",
      reason: "updated",
    };
    const astra = { ...model, id: "gpt-6.3-astra", reasoning: true };
    const host = getAiTransportHost();
    const requests: Record<string, unknown>[] = [];
    configureAiTransportHost({
      ...host,
      buildModelFetch: () => async (_, init) => {
        requests.push(await requestBody(init));
        const answer =
          requests.length === 2
            ? wireCall("lookup", "cache_probe")
            : outputMessage("Done.", `msg_${requests.length}`);
        const output = requests.length === 2 ? [deadline, answer] : [answer];
        return sseResponse([
          ...output.map((item, index) => outputItem("done", item, index)),
          completedResponse(`resp_${requests.length}`, output, { store: stored }),
        ]);
      },
    });
    try {
      const messages: Context["messages"] = [userMessage("First question.", 1)];
      const send = async (persistentReasoning?: PersistentResponsesTurn) => {
        const stream = createOpenAIResponsesTransportStreamFn();
        const options = {
          apiKey: "synthetic-history-key",
          sessionId,
          ...writerState(sessionId),
          transport: "sse",
          reasoningEffort: "high",
          persistentReasoning,
          onPayload: (payload: unknown) =>
            isRecord(payload) ? { ...payload, store: stored } : payload,
        } satisfies OpenAIResponsesOptions;
        return (await stream(astra, { messages }, options)).result();
      };
      const first = await send();
      expect(first.stopReason).toBe("stop");
      messages.push(first, userMessage("Follow-up.", 2));
      const turn = new PersistentResponsesTurn();
      const next = await send(turn);
      expect(next.errorMessage).toBeUndefined();
      expect(requests[1]?.input).toEqual([
        expect.objectContaining({ role: "user" }),
        expect.objectContaining({ role: "assistant" }),
        {
          type: "configuration_update",
          tools: { add: [{ definition: { type: "clock" } }] },
          reasoning: { experimental: { persistent: { deadline: "24h" } } },
        },
        expect.objectContaining({ role: "user" }),
      ]);
      expect(requests[1]?.reasoning).toBeUndefined();
      expect(requests[1]?.tools).not.toContainEqual({ type: "clock" });
      const call = next.content.find((item) => item.type === "toolCall");
      assert(call);
      messages.push(next, makeTextToolResult(call.id, call.name, "Done.", false, 3));
      const answer = await send(turn);
      expect(answer.stopReason).toBe("stop");
      expect(requests[2]?.reasoning).toBeUndefined();
      const result = expect.objectContaining({ type: "function_call_output" });
      if (stored) {
        expect(requests[2]?.previous_response_id).toBe("resp_2");
        expect(requests[2]?.input).toEqual([result]);
      } else {
        const prefix = requests[1]?.input;
        assert(Array.isArray(prefix));
        expect(requests[2]?.input).toEqual([
          ...prefix,
          deadline,
          expect.objectContaining({ type: "function_call" }),
          result,
        ]);
      }
      messages.push(answer, userMessage("Continue.", 4));
      const followUp = await send(new PersistentResponsesTurn());
      expect(followUp.stopReason).toBe("stop");
      const request = requests[3];
      assert(request);
      expect(request.reasoning).toBeUndefined();
      expect(request.tools).not.toContainEqual({ type: "clock" });
      if (stored) {
        expect(request.previous_response_id).toBe("resp_3");
        expect(request.input).toEqual([expect.objectContaining({ role: "user" })]);
      } else {
        expect(request.input).toMatchObject([
          { role: "user" },
          { role: "assistant" },
          { type: "configuration_update" },
          { role: "user" },
          deadline,
          { type: "function_call" },
          { type: "function_call_output" },
          { role: "assistant" },
          { role: "user" },
        ]);
      }
      messages.push(followUp, userMessage("Back to high.", 5));
      const high = await send();
      expect(high.stopReason).toBe("stop");
      expect(requests[4]?.input).not.toContainEqual(
        expect.objectContaining({ type: "configuration_update" }),
      );
      expect(requests[4]?.input).not.toContainEqual(deadline);
      expect(requests[4]?.reasoning).toMatchObject({ effort: "high" });
      messages.push(high, userMessage("Persistent again.", 6));
      expect((await send(new PersistentResponsesTurn())).stopReason).toBe("stop");
      const replay = requests[5]?.input;
      assert(Array.isArray(replay));
      expect(replay.slice(-2)).toMatchObject([{ type: "configuration_update" }, { role: "user" }]);
      expect(replay).not.toContainEqual(deadline);
      expect(replay.filter((item) => item.type === "configuration_update")).toHaveLength(1);
    } finally {
      configureAiTransportHost(host);
      cleanupSessionResources(sessionId);
    }
  },
);

it("replays an unstored ClawRouter Persistent tool turn and drops timing after capability removal", async () => {
  const astra = createModel({
    provider: "clawrouter",
    baseUrl: "https://clawrouter.example/v1",
    params: {
      persistentReasoning: {
        api: "openai-responses",
        baseUrl: "https://clawrouter.example/v1",
        deadline: "24h",
      },
    },
    id: "openai/gpt-6.3-astra",
    reasoning: true,
  });
  const deadline = {
    type: "reasoning_deadline",
    id: "rd_1",
    deadline: "2026-12-12T12:00:00Z",
    reason: "activated",
  };
  const host = getAiTransportHost();
  const requests: Record<string, unknown>[] = [];
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async (input, init) => {
      expect(input instanceof Request ? input.url : input.toString()).toBe(
        `${astra.baseUrl}/responses`,
      );
      expect(new Headers(init?.headers).get("x-request-id")).toBe(
        `run:model:${requests.length + 1}`,
      );
      requests.push(await requestBody(init));
      const output =
        requests.length === 1
          ? [deadline, reasoningItem("rs_1", "encrypted_1"), wireCall("lookup", "cache_probe")]
          : [outputMessage("Done.", `msg_${requests.length}`)];
      return sseResponse([
        ...output.map((item, index) => outputItem("done", item, index)),
        completedResponse<unknown>(`resp_${requests.length}`, output, { store: false }),
      ]);
    },
  });
  try {
    const messages: Context["messages"] = [userMessage("Look up the result.", 1)];
    const send = async (persistentReasoning?: PersistentResponsesTurn) => {
      const stream = createOpenAIResponsesTransportStreamFn();
      const options = {
        apiKey: "synthetic-history-key",
        reasoningEffort: "high",
        persistentReasoning,
      } satisfies OpenAIResponsesOptions;
      const headers = { "X-Request-ID": `run:model:${requests.length + 1}` };
      const params = persistentReasoning ? astra.params : undefined;
      return (await stream({ ...astra, headers, params }, { messages }, options)).result();
    };
    const turn = new PersistentResponsesTurn();
    const first = await send(turn);
    expect(first.errorMessage).toBeUndefined();
    const call = first.content.find((item) => item.type === "toolCall");
    assert(call);
    messages.push(first, makeTextToolResult(call.id, call.name, "Done.", false, 2));
    const answer = await send(turn);
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.model).toBe(astra.id);
      expect(request.reasoning).toEqual({ experimental: { persistent: { deadline: "24h" } } });
      expect(request.tools).toContainEqual({ type: "clock" });
      expect(request.include).toContain("reasoning.encrypted_content");
    }
    expect(requests[1]?.input).toMatchObject([
      { role: "user" },
      deadline,
      { type: "reasoning", encrypted_content: "encrypted_1" },
      { type: "function_call" },
      { type: "function_call_output" },
    ]);
    messages.push(answer, userMessage("Back to high.", 3));
    expect((await send()).stopReason).toBe("stop");
    expect(requests[2]?.input).not.toContainEqual(deadline);
    expect(requests[2]?.reasoning).toMatchObject({ effort: "high" });
  } finally {
    configureAiTransportHost(host);
  }
});

it("replays Persistent timing around encrypted reasoning after hosted search and transcript reopen", async () => {
  const sessionId = "persistent-timing-history";
  const astra = { ...model, id: "gpt-6.3-astra", reasoning: true };
  const deadline = {
    type: "reasoning_deadline",
    id: "rd_1",
    deadline: "2026-12-12T12:00:00Z",
    reason: "activated",
  };
  const reminder = {
    type: "current_time_reminder",
    id: "ctr_1",
    current_time: "2026-12-11T12:00:00Z",
  };
  const clock = [
    { type: "clock_call", id: "cc_1", call_id: "time" },
    { type: "clock_call_output", id: "cco_1", call_id: "time", output: "2026-12-11T12:00:01Z" },
  ];
  const search = { type: "web_search_call", id: "ws_1", status: "completed" };
  const reasoning = reasoningItem("rs_1", "encrypted_1");
  const answer = outputMessage("First answer.", "msg_1");
  const host = getAiTransportHost();
  const requests: Record<string, unknown>[] = [];
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async (_, init) => {
      requests.push(await requestBody(init));
      const output =
        requests.length === 1
          ? [deadline, search, reminder, reasoning, ...clock, answer]
          : [outputMessage("Second answer.", "msg_2")];
      return sseResponse([
        ...output.map((item, index) => outputItem("done", item, index)),
        completedResponse(`resp_${requests.length}`, output),
      ]);
    },
  });
  try {
    const send = async (messages: Context["messages"], persistent = true) => {
      const stream = createOpenAIResponsesTransportStreamFn();
      const options = {
        apiKey: "synthetic-history-key",
        sessionId,
        ...writerState(sessionId),
        transport: "sse",
        persistentReasoning: persistent ? new PersistentResponsesTurn() : undefined,
      } satisfies OpenAIResponsesOptions;
      return (await stream(astra, { messages }, options)).result();
    };
    const first = userMessage("First question.", 1);
    const assistant = await send([first]);
    expect(assistant.stopReason).toBe("stop");
    cleanupSessionResources(sessionId);
    const saved = JSON.stringify(sanitizeTranscriptMessage(assistant));
    const next = await send([first, JSON.parse(saved), userMessage("Follow-up.", 2)]);
    expect(next.errorMessage).toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.previous_response_id).toBeUndefined();
    const { id: _id, ...wireReasoning } = reasoning;
    expect(requests[1]?.input).toEqual([
      expect.objectContaining({ role: "user" }),
      deadline,
      reminder,
      wireReasoning,
      ...clock,
      expect.objectContaining({ role: "assistant", content: answer.content }),
      expect.objectContaining({ role: "user" }),
    ]);
    const history = [first, JSON.parse(saved), userMessage("Switch to high.", 3)];
    const high = await send(history, false);
    expect(high.stopReason).toBe("stop");
    expect(requests[2]?.input).not.toContainEqual(deadline);
    cleanupSessionResources(sessionId);
    const transcript = JSON.stringify([...history, sanitizeTranscriptMessage(high)]);
    const reopened: Context["messages"] = JSON.parse(transcript);
    const resumed = await send([...reopened, userMessage("Resume.", 4)]);
    expect(resumed.stopReason).toBe("stop");
    expect(requests[3]?.input).toMatchObject([
      { role: "user" },
      wireReasoning,
      { role: "assistant" },
      { role: "user" },
      { role: "assistant" },
      { type: "configuration_update" },
      { role: "user" },
    ]);
  } finally {
    configureAiTransportHost(host);
    cleanupSessionResources(sessionId);
  }
});

it("preserves terminal reasoning bytes from warm continuation through cold transcript replay", async () => {
  const sessionId = "reasoning-container-prefix";
  const context: Context = {
    systemPrompt: "Stable instructions.",
    messages: [userMessage("Synthetic runtime context.", 0)],
    tools: [
      { name: "cache_probe", description: "Synthetic probe", parameters: { type: "object" } },
    ],
  };
  const host = getAiTransportHost();
  const requests: Record<string, unknown>[] = [];
  const prefixes: ReturnType<typeof snapshotProviderPrefix>[] = [];
  const history = new Map<string, unknown[]>();
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async (input, init) => {
      const payload: unknown = await new Request(input, init).json();
      assert(isRecord(payload) && Array.isArray(payload.input));
      const inherited =
        typeof payload.previous_response_id === "string"
          ? history.get(payload.previous_response_id)
          : [];
      assert(inherited);
      const effectiveInput = [...inherited, ...payload.input];
      requests.push(payload);
      prefixes.push(
        snapshotProviderPrefix(
          "openai-responses",
          JSON.parse(
            stableStringify({ ...payload, input: omitResponsesReplayEnvelopes(effectiveInput) }),
          ),
        ),
      );
      const id = `response_${requests.length}`;
      const output = [
        reasoningItem(`rs_${id}`, `encrypted_${id}`),
        requests.length % 3 !== 0
          ? wireCall(id, "cache_probe")
          : outputMessage("Synthetic answer.", `msg_${id}`),
      ];
      history.set(id, [...effectiveInput, ...output]);
      const events = [
        ...output.flatMap((item, output_index) => [
          outputItem("added", item, output_index),
          outputItem(
            "done",
            item.type === "reasoning" ? { ...item, encrypted_content: `streamed_${id}_` } : item,
            output_index,
          ),
        ]),
        completedResponse(id, output, {
          usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
        }),
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  try {
    const stream = createOpenAIResponsesTransportStreamFn();
    for (let turn = 1; turn <= 4; turn++) {
      if (turn === 3) {
        context.messages.push(userMessage("Updated instructions.", 3));
      }
      if (turn === 4) {
        cleanupSessionResources(sessionId);
        const persistedTranscript = JSON.stringify(
          context.messages.map((message) => sanitizeTranscriptMessage(message)),
        );
        context.messages = JSON.parse(persistedTranscript);
      }
      context.messages.push(userMessage(`Before hook.\nVisible turn ${turn}.\nAfter hook.`, turn));
      for (let step = 0; step < 3; step++) {
        const response = await stream(model, context, {
          apiKey: "synthetic-prefix-key",
          sessionId,
          ...writerState(sessionId),
          transport: "sse",
        });
        const assistant = await response.result();
        expect(assistant.errorMessage).toBeUndefined();
        context.messages.push(assistant);
        const call = assistant.content.find((block) => block.type === "toolCall");
        expect(assistant.stopReason).toBe(step < 2 ? "toolUse" : "stop");
        if (call) {
          context.messages.push(
            makeTextToolResult(call.id, call.name, "Synthetic record.", false, turn),
          );
        }
      }
    }
    expect(requests).toHaveLength(12);
    expect(requests[8]?.previous_response_id).toBe("response_8");
    expect(requests[9]?.previous_response_id).toBeUndefined();
    for (let index = 1; index < prefixes.length; index++) {
      const previous = prefixes[index - 1];
      const next = prefixes[index];
      assert(previous && next);
      assertStableProviderPrefix(previous, next, {
        label: `request ${index + 1}`,
      });
    }
    const reopenedReasoning = prefixes[9]?.history[2];
    assert(reopenedReasoning);
    const { id: _id, ...reopenedWire } = reasoningItem("rs_response_1", "encrypted_response_1");
    expect(JSON.parse(reopenedReasoning)).toEqual(reopenedWire);
  } finally {
    configureAiTransportHost(host);
    cleanupSessionResources(sessionId);
  }
});

it.each<{ ending: string; encryptedContent?: string | null }>([
  { ending: "completed", encryptedContent: "terminal-ciphertext" },
  { ending: "completed", encryptedContent: undefined },
  { ending: "completed", encryptedContent: null },
  { ending: "stream error" },
  { ending: "error event" },
  { ending: "abort" },
  { ending: "missing terminal" },
])(
  "settles async transcript prefixes after $ending (ciphertext: $encryptedContent)",
  async ({ ending, encryptedContent }) => {
    const completed = ending === "completed";
    const controller = new AbortController();
    const reasoningId = completed ? "rs_async" : "rs_interrupted";
    const ciphertext = completed ? "streamed-ciphertext" : "item-done-ciphertext";
    const reasoning = reasoningItem(reasoningId, ciphertext);
    const ids = completed ? ["async"] : ["1", "2"];
    const calls = completed
      ? [callItem("async")]
      : [1, 2].map((index) =>
          Object.assign(callItem(String(index), { index }), { status: "completed" }),
        );
    let terminalSeen = false;
    const snapshots: unknown[] = [];
    const result = processResponsesStream(
      (async function* () {
        yield outputItem("done", reasoning);
        for (const [index, call] of calls.entries()) {
          yield outputItem("done", call, index + 1);
        }
        if (completed) {
          terminalSeen = true;
          yield completedResponse("resp_async", [
            { ...reasoning, encrypted_content: encryptedContent },
            ...calls,
          ]);
        }
        if (ending === "stream error") {
          throw new Error("Synthetic disconnect");
        }
        if (ending === "error event") {
          yield { type: "error", message: "Synthetic provider error" };
        }
        if (ending === "abort") {
          controller.abort();
        }
      })(),
      createOpenAIResponsesAssistantOutput(model),
      {
        push(event) {
          if (event.type === "toolcall_end") {
            const transcript = sanitizeTranscriptMessage(event.partial);
            assert(transcript.role === "assistant");
            snapshots.push({
              terminalSeen,
              toolCall: structuredClone(event.toolCall),
              transcript,
            });
          }
        },
      },
      model,
      { asyncToolExecution: true, signal: controller.signal },
    );
    if (completed) {
      await result;
    } else {
      await expect(result).rejects.toThrow(
        ending === "stream error"
          ? "Synthetic disconnect"
          : ending === "error event"
            ? "Synthetic provider error"
            : ending === "abort"
              ? /abort/i
              : "OpenAI Responses stream ended before a terminal response event",
      );
    }
    expect(snapshots).toEqual(
      ids.map((id) => ({
        terminalSeen: completed,
        toolCall: {
          type: "toolCall",
          id: `call_${id}|fc_${id}`,
          name: "cache_probe",
          arguments: completed ? {} : { index: Number(id) },
          async: true,
        },
        transcript: expect.objectContaining({
          content: [
            thinking(reasoningId, completed ? encryptedContent : ciphertext),
            ...ids.map((callId) => expect.objectContaining({ id: `call_${callId}|fc_${callId}` })),
          ],
        }),
      })),
    );
  },
);
