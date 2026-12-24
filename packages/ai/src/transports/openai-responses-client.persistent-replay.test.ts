import type { Context, Model } from "@openclaw/llm-core";
import { Type } from "typebox";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ProviderPromptState,
  wrapStreamFnWithProviderPromptState,
} from "../../../../src/agents/embedded-agent-runner/provider-prompt-state.js";
import type { SessionEntry } from "../../../../src/agents/sessions/session-manager-types.js";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { cleanupSessionResources } from "../session-resources.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import {
  completedEvent,
  sdkEvents,
  sdkRateLimited,
  sdkUncitedCompletion,
} from "./openai-responses-continuation.test-support.js";
import type { SdkResponse } from "./openai-responses-sdk.test-support.js";
import {
  completedResponse,
  outputItem,
  userMessage,
  wireCall,
} from "./openai-stream-cases.test-support.js";
import { buildProviderReplayContext } from "./provider-replay-context.js";

const sseState = vi.hoisted(() => ({
  outcomes: [] as Array<Error | SdkResponse>,
  requests: [] as Array<Record<string, unknown>>,
  requestBodies: [] as Uint8Array<ArrayBuffer>[],
}));

vi.mock("openai", async () => {
  const { createResponsesSdkMock } = await import("./openai-responses-sdk.test-support.js");
  return createResponsesSdkMock(sseState);
});

const requestModel = makeProviderModel("openai-responses", "openai", "gpt-6.3-astra", {
  name: "GPT-6.3 Astra",
  baseUrl: "https://api.openai.com/v1",
  contextWindow: 200_000,
}) satisfies Model<"openai-responses">;
const tools = [{ name: "lookup", description: "lookup", parameters: Type.Object({}) }];

describe("Persistent Responses replay", () => {
  beforeEach(() => {
    cleanupSessionResources();
    sseState.outcomes.length = 0;
    sseState.requests.length = 0;
    sseState.requestBodies.length = 0;
  });

  it.each([
    "archived",
    "two checkpoints",
    "two checkpoints across tasks",
    "already retained",
    "other model",
    "other session",
    "completed",
    "no deadline",
    "fixed reply completed",
    "fixed reply copied",
    "fixed reply with stored tool",
    "fixed reply with unstored tool",
    "fixed reply truncated",
    "fixed reply nonterminal",
    "fixed reply late timing",
    "fixed reply moved timing",
    "fixed reply reordered users",
    "other turn",
    "yield and failed wakes",
    "wrong yield result",
    "unmarked yield",
    "unknown custom",
    "partial error",
    "new input after yield",
  ])("replays only the same compacted Persistent deadline: %s", async (scenario) => {
    const deadline = {
      type: "reasoning_deadline",
      id: "rd_old",
      deadline: "2026-12-08T14:00:00Z",
      reason: "turn_start",
    };
    const assistant = (id: string, withDeadline = false) => ({
      role: "assistant" as const,
      responseId: id,
      provider: requestModel.provider,
      api: requestModel.api,
      model: requestModel.id,
      stopReason: "toolUse" as const,
      timestamp: 1,
      usage: {
        input: 10,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 11,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: [{ type: "toolCall" as const, id: `call_${id}`, name: "lookup", arguments: {} }],
      openclawResponsesInputReplay: {
        timing: {
          ...buildProviderReplayContext(requestModel, {
            sessionId: scenario === "other session" && id === "original" ? "other" : "session-1",
          }),
          items: [
            ...(withDeadline ? [{ index: 0, item: deadline }] : []),
            {
              index: withDeadline ? 1 : 0,
              item: {
                type: "current_time_reminder",
                id: `ctr_${id}`,
                current_time: "2026-12-07T14:01:00Z",
              },
            },
          ],
        },
      },
    });
    const fixedReply = scenario.startsWith("fixed reply");
    const freshTool = scenario.endsWith("stored tool");
    const stored = scenario === "fixed reply with stored tool";
    const original = assistant("original", scenario !== "no deadline" && !fixedReply);
    const first = assistant("one", scenario === "already retained");
    const last = assistant("two");
    const timestamp = "2026-12-07T14:01:00Z";
    const branch: SessionEntry[] = [];
    const add = (message: Extract<(typeof branch)[number], { type: "message" }>["message"]) => {
      branch.push({
        type: "message",
        id: String(branch.length),
        parentId: branch.at(-1)?.id ?? null,
        timestamp,
        message,
      });
    };
    const marker = (customType: string) =>
      branch.push({
        type: "custom_message",
        id: String(branch.length),
        parentId: branch.at(-1)?.id ?? null,
        timestamp,
        customType,
        display: false,
        content: "notice",
      });
    add({
      ...original,
      model: scenario === "other model" ? "other" : original.model,
      stopReason: scenario === "completed" ? "stop" : "toolUse",
    });
    if (scenario === "two checkpoints" || scenario === "two checkpoints across tasks") {
      if (scenario === "two checkpoints across tasks") {
        add(userMessage("another task"));
      }
      const kept = String(branch.length);
      add(assistant("earlier"));
      branch.push({
        type: "compaction",
        id: "earlier-checkpoint",
        parentId: kept,
        timestamp,
        firstKeptEntryId: kept,
        summary: "earlier summary",
        tokensBefore: 100,
      });
      add(assistant("later"));
    }
    if (scenario === "other turn") {
      add(userMessage("unrelated"));
    }
    if (
      [
        "yield and failed wakes",
        "wrong yield result",
        "unmarked yield",
        "unknown custom",
        "partial error",
        "new input after yield",
      ].includes(scenario)
    ) {
      add({
        ...assistant("pause"),
        content: [{ type: "toolCall", id: "call_pause", name: "sessions_yield", arguments: {} }],
      });
      add({
        role: "toolResult",
        toolCallId: scenario === "wrong yield result" ? "other" : "call_pause",
        toolName: "sessions_yield",
        isError: false,
        content: [],
        timestamp: 2,
      });
      if (scenario !== "unmarked yield") {
        marker("openclaw.sessions_yield");
      }
      add(userMessage("wake"));
      marker("openclaw.runtime-context");
      const error = {
        ...last,
        stopReason: "error" as const,
        content: scenario === "partial error" ? last.content : [],
        responseId: undefined,
        openclawResponsesInputReplay: undefined,
      };
      add(error);
      marker("run-failed-before-reply");
      add(userMessage("continue"));
      if (scenario === "new input after yield") {
        add(userMessage("other task"));
      }
      add(assistant("resumed"));
      add({
        role: "custom",
        customType: scenario === "unknown custom" ? "unrelated" : "openclaw.nested-tool.v1",
        display: false,
        content: "activity",
        timestamp: 3,
      });
    }
    const firstKeptEntryId = String(branch.length);
    add(first);
    branch.push({
      type: "compaction",
      id: "checkpoint",
      parentId: firstKeptEntryId,
      timestamp,
      firstKeptEntryId,
      summary: "summary",
      tokensBefore: 100,
    });

    const messages: Context["messages"] = [userMessage("summary")];
    for (const message of [first, last]) {
      messages.push(message, {
        role: "toolResult",
        toolName: "lookup",
        toolCallId: `call_${message.responseId}`,
        content: [{ type: "text", text: "done" }],
        timestamp: 2,
        isError: false,
      });
    }
    for (const text of ["resume", "follow-up"]) {
      const rejected = {
        ...last,
        content: [],
        responseId: undefined,
        openclawResponsesInputReplay: undefined,
        stopReason: "error" as const,
        errorMessage: "rejected",
      };
      messages.push(userMessage(text), rejected);
    }
    if (fixedReply) {
      const { openclawResponsesInputReplay: _timing, ...fixed } = last;
      messages.push({
        ...fixed,
        responseId: "fixed",
        stopReason: scenario === "fixed reply truncated" ? "length" : "stop",
        ...(scenario === "fixed reply nonterminal" ? { endTurn: false } : {}),
        content: [{ type: "text", text: "Fixed-effort reply." }],
      });
    }
    messages.push(userMessage("continue"));
    if (scenario === "fixed reply late timing") {
      messages.push({ ...first, responseId: "later" });
    }
    if (freshTool) {
      const freshDeadline = { ...deadline, id: "rd_new" };
      const call = { ...wireCall("fresh", "lookup"), status: "completed" };
      sseState.outcomes.push(
        sdkEvents(
          outputItem("done", freshDeadline),
          outputItem("added", { ...call, arguments: "" }, 1),
          outputItem("done", call, 1),
          completedResponse("resp_lookup", [freshDeadline, call], { store: stored }),
        ),
      );
    }
    sseState.outcomes.push(sdkUncitedCompletion("resp_new", "ack"));
    const stream = wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAIResponsesTransportStreamFn(),
      state: {},
      persistent: true,
      readBranch: () => branch,
      effectiveContextTokenBudget: 272000,
    });
    const options = {
      apiKey: "synthetic-key",
      sessionId: "session-1",
      ...(freshTool ||
      scenario === "fixed reply copied" ||
      scenario === "fixed reply moved timing" ||
      scenario === "fixed reply reordered users"
        ? {
            onPayload: (payload: unknown) => {
              if (freshTool && payload && typeof payload === "object") {
                return { ...payload, store: stored };
              }
              // Test a JSON reconstruction, not a clone preserving SDK-only properties.
              // oxlint-disable-next-line unicorn/prefer-structured-clone
              const copy = JSON.parse(JSON.stringify(payload));
              if (scenario === "fixed reply moved timing") {
                const index = copy.input.findIndex(
                  (item: { type?: string }) => item.type === "current_time_reminder",
                );
                copy.input.push(...copy.input.splice(index, 1));
              } else if (scenario === "fixed reply reordered users") {
                const firstUser = copy.input.findIndex(
                  (item: { role?: string }) => item.role === "user",
                );
                const lastUser = copy.input.findLastIndex(
                  (item: { role?: string }) => item.role === "user",
                );
                [copy.input[firstUser], copy.input[lastUser]] = [
                  copy.input[lastUser],
                  copy.input[firstUser],
                ];
              }
              return copy;
            },
          }
        : {}),
    };
    const send = async () => (await stream(requestModel, { messages, tools }, options)).result();
    const fresh =
      freshTool || scenario === "fixed reply completed" || scenario === "fixed reply copied";
    if (fixedReply && !fresh) {
      const failure = await send().catch((error: unknown) => error);
      expect(failure).toMatchObject(
        failure instanceof Error
          ? { message: expect.stringContaining("Persistent lost the response chain") }
          : {
              stopReason: "error",
              errorMessage: expect.stringContaining("Persistent lost the response chain"),
            },
      );
      expect(sseState.requests).toHaveLength(0);
      return;
    }
    if (
      !fresh &&
      !["archived", "two checkpoints", "already retained", "yield and failed wakes"].includes(
        scenario,
      )
    ) {
      await expect(send()).rejects.toThrow("Persistent lost the response chain");
      expect(sseState.requests).toHaveLength(0);
      return;
    }
    const answer = await send();
    expect(answer.stopReason, answer.errorMessage).toBe(freshTool ? "toolUse" : "stop");
    expect(sseState.requestBodies).toHaveLength(1);
    const body = JSON.parse(new TextDecoder().decode(sseState.requestBodies[0]));
    const input = body.input;
    if (!Array.isArray(input)) {
      throw new Error("Expected full history");
    }
    if (fresh) {
      expect(body.previous_response_id).toBeUndefined();
      const index = input.findIndex((item) => item.type === "configuration_update");
      expect(index).toBeGreaterThan(0);
      expect(input.slice(index - 1)).toMatchObject([
        { role: "assistant", content: [{ text: "Fixed-effort reply." }] },
        {
          type: "configuration_update",
          reasoning: { experimental: { persistent: { deadline: "24h" } } },
        },
        { role: "user", content: [{ text: "continue" }] },
      ]);
      expect(
        input.filter(
          (item) =>
            item.type === "current_time_reminder" ||
            item.type === "reasoning_deadline" ||
            item.type === "configuration_update",
        ),
      ).toHaveLength(1);
      if (freshTool) {
        const call = answer.content.find((item) => item.type === "toolCall");
        if (!call) {
          throw new Error("Missing fresh tool call");
        }
        messages.push(answer, {
          role: "toolResult",
          toolName: call.name,
          toolCallId: call.id,
          content: [{ type: "text", text: "fresh result" }],
          timestamp: 3,
          isError: false,
        });
        const followup = await send();
        expect(followup.stopReason, followup.errorMessage).toBe("stop");
        expect(sseState.requestBodies).toHaveLength(2);
        const wire = JSON.parse(new TextDecoder().decode(sseState.requestBodies[1]));
        expect(wire.previous_response_id).toBe(stored ? "resp_lookup" : undefined);
        const result = { type: "function_call_output", call_id: "call_fresh" };
        if (stored) {
          expect(wire.input).toMatchObject([result]);
        } else {
          expect(wire.input.slice(-3)).toMatchObject([
            { type: "reasoning_deadline", id: "rd_new" },
            { type: "function_call", call_id: "call_fresh" },
            result,
          ]);
        }
      }
      return;
    }
    expect(
      input.filter(
        (item) =>
          item.type === "reasoning_deadline" ||
          item.type === "current_time_reminder" ||
          item.type === "configuration_update",
      ),
    ).toMatchObject([deadline, { id: "ctr_one" }, { id: "ctr_two" }]);
    expect(input.slice(1, 4)).toMatchObject([
      deadline,
      { id: "ctr_one" },
      { type: "function_call", call_id: "call_one" },
    ]);
    expect(JSON.stringify(input)).not.toContain("call_original");
  });

  it("retries the first Persistent request after a rate limit", async () => {
    sseState.outcomes.push(
      sdkRateLimited("resp_failed"),
      sdkUncitedCompletion("resp_answer", "finished"),
    );
    const stream = wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAIResponsesTransportStreamFn(),
      state: {},
      persistent: true,
      effectiveContextTokenBudget: 272_000,
    });
    const send = async () =>
      (
        await stream(
          { ...requestModel, reasoning: true },
          { messages: [userMessage("start", 1)] },
          { apiKey: "synthetic-key" },
        )
      ).result();
    expect((await send()).stopReason).toBe("error");
    const answer = await send();
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    expect(sseState.requests).toHaveLength(2);
    expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
    expect(sseState.requests[1]?.input).toEqual(sseState.requests[0]?.input);
  });

  it.each([
    "retry",
    "committed",
    "unstored",
    "unmarked",
    "other response",
    "changed call",
    "other result",
    "duplicate",
    "reordered",
    "wrong name",
    "missing",
    "different account",
    "other model",
  ])("binds a compacted Persistent tool result to its original response: %s", async (scenario) => {
    const model = { ...requestModel, reasoning: true };
    const state: ProviderPromptState = {};
    const stream = wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAIResponsesTransportStreamFn(),
      state,
      persistent: true,
      effectiveContextTokenBudget: 272000,
    });
    const send = async (messages: Context["messages"], apiKey = "synthetic") =>
      (
        await stream(
          model,
          { messages, tools },
          {
            apiKey,
            sessionId: "session-1",
            onPayload: (payload) =>
              payload && typeof payload === "object"
                ? { ...payload, store: scenario !== "unstored" }
                : payload,
          },
        )
      ).result();
    const reasoning = {
      type: "reasoning",
      id: "rs_cut",
      summary: [],
      encrypted_content: "opaque",
    };
    const batch = [
      { ...wireCall("cut", "lookup"), status: "completed" },
      { ...wireCall("second", "lookup"), status: "completed" },
    ];
    sseState.outcomes.push(
      sdkEvents(
        outputItem("added", reasoning),
        outputItem("done", reasoning),
        ...batch.flatMap((tool, i) => [
          outputItem("added", { ...tool, arguments: "" }, i + 1),
          outputItem("done", tool, i + 1),
        ]),
        completedResponse("resp_cut", [reasoning, ...batch], { store: scenario !== "unstored" }),
      ),
      sdkUncitedCompletion("resp_end", "done"),
    );
    const result = await send([userMessage("original task")]);
    expect(result.stopReason, result.errorMessage).toBe("toolUse");
    const calls = result.content.filter((item) => item.type === "toolCall");
    expect(calls).toHaveLength(2);
    if (!calls[0] || !calls[1]) {
      throw new Error("Incomplete tool batch");
    }
    const firstCall = calls[0];
    if (scenario !== "unmarked") {
      state.persistentReasoning?.recordCompaction([result]);
    }
    const results = calls.map((call, i) => ({
      role: "toolResult" as const,
      toolName: scenario === "wrong name" ? "different" : call.name,
      toolCallId:
        scenario === "other result"
          ? "call_other"
          : scenario === "duplicate"
            ? firstCall.id
            : call.id,
      content: [{ type: "text" as const, text: `executed ${i}` }],
      isError: false,
      timestamp: 2,
    }));
    const messages: Context["messages"] = [
      userMessage("checkpoint"),
      {
        ...result,
        model: scenario === "other model" ? "other" : result.model,
        responseId: scenario === "other response" ? "resp_other" : result.responseId,
        content:
          scenario === "changed call"
            ? [{ ...calls[0], arguments: { changed: true } }, calls[1]]
            : calls,
      },
      ...(scenario === "reordered"
        ? results.toReversed()
        : scenario === "missing"
          ? results.slice(1)
          : results),
    ];
    if (scenario === "retry") {
      for (const failure of [sdkRateLimited("resp_failed"), new Error("disconnected")]) {
        sseState.outcomes.unshift(failure);
        expect((await send(messages)).stopReason).toBe("error");
        expect(sseState.requests.pop()).toHaveProperty("previous_response_id", "resp_cut");
      }
    }
    const answer = await send(messages, scenario === "different account" ? "different" : undefined);
    if (!["committed", "unstored", "retry"].includes(scenario)) {
      expect(answer.errorMessage).toContain("Persistent lost the response chain");
      expect(sseState.requests).toHaveLength(1);
      return;
    }
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    expect(sseState.requests).toHaveLength(2);
    if (scenario === "unstored") {
      expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
      expect(sseState.requests[1]?.input).toMatchObject([
        { role: "user" },
        reasoning,
        ...batch,
        { type: "function_call_output", call_id: "call_cut" },
        { type: "function_call_output", call_id: "call_second" },
      ]);
      return;
    }
    expect(sseState.requests[1]).toMatchObject({
      previous_response_id: "resp_cut",
      reasoning: { experimental: { persistent: { deadline: "24h" } } },
      input: [
        { type: "function_call_output", call_id: "call_cut", output: "executed 0" },
        { type: "function_call_output", call_id: "call_second", output: "executed 1" },
      ],
    });
  });

  it.each([true, false])("links settled Persistent turns only when stored: %s", async (stored) => {
    const model = { ...requestModel, reasoning: true };
    const first = completedEvent("resp_done", "finished");
    const deadline = {
      type: "reasoning_deadline",
      id: "rd_first",
      deadline: "2026-12-12T12:00:00Z",
      reason: "activated",
    };
    sseState.outcomes.push(
      sdkEvents(outputItem("done", deadline, 0), {
        ...first,
        response: {
          ...first.response,
          store: stored,
          output: [deadline, ...first.response.output],
        },
      }),
      sdkUncitedCompletion("resp_next", "next"),
    );
    const messages: Context["messages"] = [userMessage("start", 1)];
    const turn = async () => {
      const stream = wrapStreamFnWithProviderPromptState({
        streamFn: createOpenAIResponsesTransportStreamFn(),
        state: {},
        persistent: true,
        effectiveContextTokenBudget: 272_000,
      });
      const options = {
        apiKey: "synthetic-key",
        sessionId: "session-1",
        onPayload: (payload: unknown) =>
          payload && typeof payload === "object" ? { ...payload, store: true } : payload,
      };
      return (await stream(model, { messages, tools: [] }, options)).result();
    };
    const answer = await turn();
    expect(answer.stopReason).toBe("stop");
    messages.push(answer, userMessage("next", 2));
    expect((await turn()).stopReason).toBe("stop");
    if (stored) {
      expect(sseState.requests[1]?.previous_response_id).toBe("resp_done");
      expect(sseState.requests[1]?.input).toHaveLength(1);
    } else {
      expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
      expect(sseState.requests[1]?.input).toMatchObject([
        { role: "user" },
        deadline,
        { role: "assistant" },
        { role: "user" },
      ]);
    }
  });
});
