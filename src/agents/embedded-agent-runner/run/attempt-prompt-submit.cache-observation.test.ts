import assert from "node:assert/strict";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createAssistant,
  createAssistantResultStream,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { recordRuntimeContextProjection } from "../prompt-cache-observability.js";
import { createPromptCacheRequestObserver } from "../prompt-cache-request-observer.js";
import { clearEmbeddedSessionPromptStates } from "../session-prompt-state.js";
import { submitEmbeddedAttemptPrompt } from "./attempt-prompt-submit.js";
import { createBaseInput, createSession, sessionId } from "./attempt-prompt-submit.test-support.js";
import { sanitizeReplayToolCallIdsForStream } from "./attempt-tool-call-replay-sanitization.js";

// This suite feeds synthetic request prefixes to the cache observer on purpose; it exercises
// observation and compaction skipping, not the session prefix invariant.
beforeEach(() => {
  vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "0");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

afterEach(() => clearEmbeddedSessionPromptStates([sessionId]));

it("rechecks request authority after asynchronous observation before dispatch", async () => {
  const { activeSession } = createSession();
  const provider = vi.fn<StreamFn>();
  activeSession.agent.streamFn = provider;
  let active = true;
  await expect(
    submitEmbeddedAttemptPrompt({
      ...createBaseInput(),
      activeSession,
      assertHostActive: () => assert(active, "request revoked"),
      onModelRequest: async () => {
        active = false;
        return undefined;
      },
      promptActiveSession: async (_prompt, options) => {
        options?.preflightResult?.(true);
        await activeSession.agent.streamFn(testModel, { messages: [] });
      },
    }),
  ).rejects.toThrow("request revoked");
  expect(provider).not.toHaveBeenCalled();
});

it.each([
  { name: "accepts carrier movement alone", edit: false },
  { name: "rejects an ordinary message edit during carrier movement", edit: true },
])("$name on the same normalized tool continuation", async ({ edit }) => {
  vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "1");
  const { activeSession } = createSession();
  const observer = createPromptCacheRequestObserver(
    { sessionId: `${sessionId}-normalized-${edit}`, streamStrategy: "test" },
    () => {},
  );
  activeSession.agent.streamFn = (model) =>
    createAssistantResultStream(createAssistant(model, "Done."));
  const user = { role: "user", content: "read the markers", timestamp: 1 } as const;
  const carrier = {
    role: "user",
    content: "context",
    timestamp: 2,
    runtimeContextCarrier: true,
    runtimeContextCarrierRetained: false,
  } as const;
  await submitEmbeddedAttemptPrompt({
    ...createBaseInput(),
    activeSession,
    normalizeToolCallIds: (messages) =>
      sanitizeReplayToolCallIdsForStream({
        messages,
        mode: "strict",
        repairToolUseResultPairing: true,
      }),
    onModelRequest: async (model, context) => {
      await observer.onModelRequest(model, context);
      return undefined;
    },
    promptActiveSession: async (_prompt, options) => {
      options?.preflightResult?.(true);
      const send = async (messages: Parameters<StreamFn>[1]["messages"]) => {
        recordRuntimeContextProjection(undefined, messages);
        await activeSession.agent.streamFn(testModel, { messages });
      };
      const priorReply = createAssistant(testModel, "prior answer");
      await send([user, carrier, priorReply]);
      const toolCallId = "call-1";
      const toolLoop: Parameters<StreamFn>[1]["messages"] = [
        user,
        edit ? { ...priorReply, content: [{ type: "text", text: "edited answer" }] } : priorReply,
        {
          ...createAssistant(testModel, ""),
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: toolCallId, name: "exec", arguments: {} }],
        },
        {
          role: "toolResult",
          toolCallId,
          toolName: "exec",
          content: [{ type: "text", text: "markers" }],
          isError: false,
          timestamp: 3,
        },
        carrier,
      ];
      if (edit) {
        await expect(send(toolLoop)).rejects.toThrow("historyRewrite");
      } else {
        await send(toolLoop);
        await expect(send([{ ...user, content: "edited" }, ...toolLoop.slice(1)])).rejects.toThrow(
          "historyRewrite",
        );
      }
    },
  });
});

it("observes canonical request prefixes before managed cache consumption and skips compaction", async () => {
  const { activeSession } = createSession();
  const observations = vi.fn<Parameters<typeof createPromptCacheRequestObserver>[1]>();
  const observer = createPromptCacheRequestObserver(
    { sessionId: "prompt-submit-cache-observer", streamStrategy: "test" },
    observations,
  );
  const observeRequest = vi.fn(
    async (...args: Parameters<typeof observer.onModelRequest>): Promise<undefined> => {
      await observer.onModelRequest(...args);
    },
  );
  const provider: StreamFn = (model) =>
    createAssistantResultStream(createAssistant(model, "Done."));
  activeSession.agent.streamFn = (model, context, options) =>
    provider(model, { ...context, systemPrompt: undefined, tools: undefined }, options);
  const systemPrompt = `Stable prefix${SYSTEM_PROMPT_CACHE_BOUNDARY}stable suffix`;
  const tool = { name: "read", description: "Read text", parameters: Type.Object({}) };
  const cases = [
    [10_000, false, null],
    [0, true, null],
    [10_000, false, [{ code: "tools", detail: "1 -> 1 tools; description: tool[1]" }]],
  ] as const;

  await submitEmbeddedAttemptPrompt({
    ...createBaseInput(),
    activeSession,
    onModelRequest: observeRequest,
    promptActiveSession: async (_prompt, options) => {
      options?.preflightResult?.(true);
      const request = async (context: Parameters<StreamFn>[1]) =>
        (await activeSession.agent.streamFn(testModel, context)).result();
      for (const [index, [cacheRead, broke, changes]] of cases.entries()) {
        await request({
          systemPrompt,
          messages: [],
          tools: [{ ...tool, description: index === 2 ? "Read workspace text" : tool.description }],
        });
        observer.onModelUsage({ input: 10_000 - cacheRead, cacheRead, cacheWrite: 0 });
        const expected = { requestIndex: index + 1, messageCount: 0, broke, cacheRead, changes };
        expect(observations).toHaveBeenCalledTimes(index + 1);
        expect(observations.mock.lastCall?.[0]).toMatchObject(expected);
        if (index === 0) {
          activeSession.isCompacting = true;
          await request({ systemPrompt: "Summarize", messages: [], tools: [] });
          activeSession.isCompacting = false;
        }
      }
    },
  });

  expect(observeRequest.mock.calls[0]?.[1]).toMatchObject({ systemPrompt, tools: [tool] });
});
