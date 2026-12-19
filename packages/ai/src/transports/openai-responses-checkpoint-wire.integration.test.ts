import { expect, it, onTestFinished, vi } from "vitest";
import { wrapStreamFnWithProviderPromptState } from "../../../../src/agents/embedded-agent-runner/provider-prompt-state.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import {
  responsesPromptObserver,
  type ResponsesPromptObservation,
} from "./openai-responses-contracts.js";
import { createResponsesLoopbackServer } from "./openai-responses-loopback.test-support.js";
import { createResponsesPromptEgressObserver } from "./openai-responses-prompt-observer-internal.js";
import {
  createCompactionContext,
  createReplayModel,
  userMessage,
} from "./openai-responses-prompt-observer.test-support.js";
import { completedResponse, wireMessage } from "./openai-stream-cases.test-support.js";

it.each(["sse", "websocket", "websocket-cached"] as const)(
  "preserves active inline checkpoint at the serialized %s boundary",
  async (transport) => {
    vi.stubEnv("VITEST", "1");
    vi.stubEnv("OPENCLAW_LIVE_OPENAI_LONG_CONTEXT", "1");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv(
      "OPENCLAW_TEST_HISTORY_FINGERPRINTS",
      ["a", "b", "c"].map((value) => value.repeat(64)).join(":"),
    );
    const model = createReplayModel();
    const identity = { sessionId: `checkpoint-wire-${transport}` };
    const context = createCompactionContext(model, identity);
    const recall =
      "Reply with the durable beginning, middle, and end markers in that order, separated by |, and nothing else.";
    context.messages[2] = userMessage(recall, 2);
    context.messages.push(
      userMessage("current runtime facts", 3, { operatorMessage: { turnScoped: true } }),
    );
    const prior = context.messages[1];
    const canonical = prior?.role === "assistant" ? prior.providerReplay : undefined;
    if (!canonical?.data || !canonical.id) {
      throw new Error("Missing active synthetic checkpoint");
    }
    const server = await createResponsesLoopbackServer(() => [
      completedResponse("resp_done", [wireMessage("msg_done", "done")]),
    ]);
    onTestFinished(() => server.close());
    const observations: Array<Record<string, unknown>> = [];
    const streamFn = wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAIResponsesTransportStreamFn(),
      state: {},
      effectiveContextTokenBudget: 922_000,
      recordEvent: (type, data) => {
        if (type === "provider.prompt.observed" && data) {
          observations.push(data);
        }
      },
    });
    const stream = await streamFn(model, structuredClone(context), {
      ...identity,
      apiKey: "synthetic-only",
      transport,
      onPayload: (payload) => ({
        ...(payload as object),
        service_tier: "priority",
        context_management: [{ type: "compaction", compact_threshold: 350_000 }],
      }),
    });
    expect((await stream.result()).stopReason).toBe("stop");
    expect(server.requests.length).toBe(1);
    expect(server.connections).toBe(transport === "sse" ? 0 : 1);
    const input = server.requests[0]?.input;
    if (!Array.isArray(input)) {
      throw new Error("Missing serialized input");
    }
    expect(input.filter((item) => item?.type === "compaction").length).toBe(1);
    expect(input[0]?.type === "compaction").toBe(true);
    expect(input[0]?.encrypted_content === canonical.data).toBe(true);
    expect(input[0]?.id === canonical.id).toBe(true);
    expect(input.at(-2)?.role === "user" && input.at(-1)?.role === "developer").toBe(true);
    expect(JSON.stringify(input.at(-2)?.content).includes(recall)).toBe(true);
    expect(observations.length).toBe(1);
    expect(observations[0]?.historyProof).toMatchObject({ recall: true, continued: false });
    const emitted = JSON.stringify(observations);
    for (const sensitive of [
      canonical.data,
      canonical.id,
      "synthetic-only",
      "current runtime facts",
      recall,
    ]) {
      expect(emitted.includes(sensitive)).toBe(false);
    }
    expect(observations[0]?.checkpoint).toEqual({
      matches: true,
      missing: false,
      duplicate: false,
      first: true,
      count: 1,
    });
  },
);

it("separates damaged checkpoints without exposing request or replay contents", () => {
  const context = createCompactionContext(createReplayModel(), { sessionId: "synthetic" });
  const prior = context.messages[1];
  const replay = prior?.role === "assistant" ? prior.providerReplay : undefined;
  if (!replay?.data || !replay.id) {
    throw new Error("Missing active synthetic checkpoint");
  }
  const item = { type: "compaction", encrypted_content: replay.data, id: replay.id };
  const options = {};
  const observations: ResponsesPromptObservation[] = [];
  responsesPromptObserver.set(options, (value) => observations.push(value));
  const metadata = { egress: "responses-sdk", payloadVariant: "initial" } as const;
  vi.stubEnv("VITEST", "1");
  vi.stubEnv("OPENCLAW_LIVE_OPENAI_LONG_CONTEXT", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  createResponsesPromptEgressObserver(options, context, { input: [item] })?.(
    { input: [item] },
    metadata,
  );
  expect(observations.pop()).not.toHaveProperty("checkpoint");
  vi.stubEnv("OPENCLAW_LIVE_OPENAI_LONG_CONTEXT", "1");
  const observe = createResponsesPromptEgressObserver(options, context, { input: [item] });
  for (const input of [
    [{ ...item, encrypted_content: "private-change" }],
    [{ ...item, id: "private-id" }],
    [],
    [item, item],
    [{ role: "user", content: "private-marker" }, item],
  ]) {
    observe?.({ input, instructions: "private-instructions" }, metadata);
  }
  const serialized = JSON.stringify(observations);
  for (const sensitive of [replay.data, replay.id, "private-"]) {
    expect(serialized.includes(sensitive)).toBe(false);
  }
  expect(observations.map((value) => value.checkpoint)).toEqual([
    { matches: false, missing: false, duplicate: false, first: true, count: 1 },
    { matches: false, missing: false, duplicate: false, first: true, count: 1 },
    { matches: false, missing: true, duplicate: false, first: false, count: 0 },
    { matches: false, missing: false, duplicate: true, first: true, count: 2 },
    { matches: true, missing: false, duplicate: false, first: false, count: 1 },
  ]);
});
