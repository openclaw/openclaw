import { createHash, randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../packages/ai/src/host.js";
import { cleanupSessionResources } from "../packages/ai/src/session-resources.js";
import { createOpenAIResponsesTransportStreamFn } from "../packages/ai/src/transports/openai-responses-client.js";
import type { SdkResponse } from "../packages/ai/src/transports/openai-responses-sdk.test-support.js";
const sdk = vi.hoisted(() => ({
  outcomes: [] as SdkResponse[],
  requestBodies: [] as Uint8Array<ArrayBuffer>[],
}));
vi.mock("openai", async () => {
  const { createResponsesSdkMock } =
    await import("../packages/ai/src/transports/openai-responses-sdk.test-support.js");
  return createResponsesSdkMock(sdk);
});
import {
  responsesPromptObserver,
  type ResponsesPromptObservation,
} from "../packages/ai/src/transports/openai-responses-contracts.js";
import { createResponsesPromptEgressObserver } from "../packages/ai/src/transports/openai-responses-prompt-observer-internal.js";
import {
  createReplayModel,
  userMessage,
} from "../packages/ai/src/transports/openai-responses-prompt-observer.test-support.js";
import {
  completedResponse,
  outputItem,
  wireMessage,
} from "../packages/ai/src/transports/openai-stream-cases.test-support.js";
import { wrapStreamFnWithProviderPromptState } from "../src/agents/embedded-agent-runner/provider-prompt-state.js";
import { createResourceLoader } from "../src/agents/sessions/agent-session-loop-resource-loader.test-support.js";
import { AuthStorage } from "../src/agents/sessions/auth-storage.js";
import { ModelRegistry } from "../src/agents/sessions/model-registry.js";
import { createAgentSession } from "../src/agents/sessions/sdk.js";
import { SessionManager } from "../src/agents/sessions/session-manager.js";
import { SettingsManager } from "../src/agents/sessions/settings-manager.js";
import {
  createOpenAIFastModeWrapper,
  createOpenAIResponsesContextManagementWrapper,
} from "../src/llm/providers/stream-wrappers/openai.js";
import { buildDenseContext } from "./helpers/openai-long-context-live.js";

it.each([true, false])(
  "checks historical seed and final user instruction with managed=%s",
  async (managed) => {
    vi.stubEnv("VITEST", "1");
    vi.stubEnv("OPENCLAW_LIVE_OPENAI_LONG_CONTEXT", "1");
    const initial = getAiTransportHost();
    configureAiTransportHost({ ...initial, requiresManagedTransport: () => managed });
    onTestFinished(() => {
      configureAiTransportHost(initial);
      vi.unstubAllEnvs();
    });
    const model = { ...createReplayModel(), contextWindow: 1_050_000, maxTokens: 128_000 };
    const markers = ["BEGIN", "MIDDLE", "END"].map(
      (label) => `DURABLE-${label}-${randomUUID().toUpperCase()}`,
    );
    const seed = [
      `Remember durable beginning marker ${markers[0]}.`,
      `Remember durable middle marker ${markers[1]}.`,
      `Remember durable end marker ${markers[2]}.`,
      `Reply exactly ${markers.join("|")}`,
    ].join("\n");
    const dense =
      buildDenseContext({ marker: `DENSE-1-${randomUUID().toUpperCase()}`, chars: 1_200_000 }) +
      "\nReply exactly DENSE-1-OK.";
    const recall =
      "Reply with the durable beginning, middle, and end markers in that order, separated by |, and nothing else.";
    const fingerprints = markers
      .map((value) => createHash("sha256").update(value).digest("hex"))
      .join(":");
    vi.stubEnv("OPENCLAW_TEST_HISTORY_FINGERPRINTS", fingerprints);
    expect(markers.some((m) => dense.includes(m) || recall.includes(m))).toBe(false);
    sdk.requestBodies.length = 0;
    sdk.outcomes.length = 0;
    onTestFinished(() => {
      cleanupSessionResources();
      sdk.requestBodies.length = 0;
    });
    for (const turn of [1, 2, 3]) {
      const message = wireMessage(
        `msg_${turn}`,
        turn === 1 ? markers.join("|") : turn === 2 ? "DENSE-1-OK" : "done",
      );
      const output =
        turn === 2
          ? [
              { type: "compaction", id: "cmp_inline", encrypted_content: "opaque-test-only" },
              message,
            ]
          : [message];
      const events = [
        ...output.flatMap((item, index) => [
          outputItem("added", item, index),
          outputItem("done", item, index),
        ]),
        completedResponse(`resp_${turn}`, output, {
          usage: {
            input_tokens: turn === 2 ? 400000 : 20,
            output_tokens: 5,
            total_tokens: turn === 2 ? 400005 : 25,
          },
        }),
      ];
      sdk.outcomes.push({
        data: (async function* () {
          yield* events;
        })(),
        response: new Response(null, { status: 200 }),
      });
    }
    const auth = AuthStorage.inMemory();
    auth.setRuntimeApiKey(model.provider, "synthetic-only");
    const manager = SessionManager.inMemory();
    const { session } = await createAgentSession({
      model,
      thinkingLevel: "low",
      systemPrompt: "Stable instructions",
      tools: [],
      sessionManager: manager,
      modelRegistry: ModelRegistry.inMemory(auth),
      resourceLoader: await createResourceLoader(() => {}),
      settingsManager: SettingsManager.inMemory({
        transport: "sse",
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    });
    onTestFinished(() => {
      session.dispose();
    });
    const observations: Record<string, unknown>[] = [];
    const stream = wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAIFastModeWrapper(
        createOpenAIResponsesContextManagementWrapper(createOpenAIResponsesTransportStreamFn(), {
          responsesServerCompaction: true,
          responsesCompactThreshold: 350_000,
        }),
      ),
      state: {},
      effectiveContextTokenBudget: 922_000,
      recordEvent: (type, data) => {
        if (type === "provider.prompt.observed" && data) {
          observations.push(data);
        }
      },
    });
    session.agent.streamFn = (m, ctx, options) =>
      stream(
        m,
        {
          ...ctx,
          messages: [
            ...ctx.messages,
            userMessage("current time", Date.now(), { operatorMessage: { turnScoped: true } }),
          ],
        },
        {
          ...options,
          apiKey: "synthetic-only",
          transport: "sse",
          sessionId: manager.getSessionId(),
        },
      );
    for (const prompt of [seed, dense, recall]) {
      await session.prompt(prompt);
      const reply = session.agent.state.messages.at(-1);
      expect(reply?.role === "assistant" && reply.stopReason === "stop").toBe(true);
    }
    expect(sdk.requestBodies.length).toBe(3);
    const facts = sdk.requestBodies.map((body) => {
      const request = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
      const input = Array.isArray(request.input) ? request.input : [];
      const users = input.filter((item) => item.role === "user");
      const text = (item: unknown) => JSON.stringify(item ?? null);
      return {
        continued: typeof request.previous_response_id === "string",
        seed: markers.map((marker) =>
          users.slice(0, -1).some((item) => text(item).includes(marker)),
        ),
        echo: markers.map((marker) =>
          input.some((item) => item.role === "assistant" && text(item).includes(marker)),
        ),
        dense: text(users.at(-1)).includes("DENSE-1-OK"),
        recall: text(users.at(-1)).includes(recall),
        checkpoint: input[0]?.type === "compaction",
        priority: request.service_tier === "priority",
        threshold:
          Array.isArray(request.context_management) &&
          request.context_management[0]?.compact_threshold === 350000,
      };
    });
    expect(facts[1]).toEqual({
      continued: false,
      seed: [true, true, true],
      echo: [true, true, true],
      dense: true,
      recall: false,
      checkpoint: false,
      priority: true,
      threshold: true,
    });
    expect(facts[2]).toMatchObject({
      continued: false,
      recall: true,
      checkpoint: true,
      threshold: true,
      priority: true,
    });
    expect(observations.length).toBe(3);
    const emitted = JSON.stringify(observations);
    for (const value of [
      ...markers,
      ...fingerprints.split(":"),
      recall,
      "synthetic-only",
      "opaque-test-only",
      "current time",
    ]) {
      expect(emitted.includes(value)).toBe(false);
    }
    expect(observations[1]?.historyProof).toEqual({
      seedBegin: true,
      seedMiddle: true,
      seedEnd: true,
      echoBegin: true,
      echoMiddle: true,
      echoEnd: true,
      dense: true,
      recall: false,
      continued: false,
      seedBound: true,
      parentMatchesSeed: false,
      stateless: false,
    });
    expect(observations[2]?.historyProof).toMatchObject({
      dense: false,
      recall: true,
      continued: false,
    });
    const messages = [
      {
        role: "user",
        content:
          seed.replaceAll(markers[1]!, `DURABLE-MIDDLE-${randomUUID().toUpperCase()}`) +
          "\n" +
          recall,
      },
      { role: "assistant", content: markers[1] },
      { role: "user", content: "different instruction" },
      { role: "developer", content: seed + "\n" + recall },
    ];
    const options = { sessionId: "unrelated-session" };
    const samples: ResponsesPromptObservation[] = [];
    responsesPromptObserver.set(options, (observation) => samples.push(observation));
    const observe = createResponsesPromptEgressObserver(options, { messages: [] });
    observe?.(
      { input: messages, previous_response_id: "resp_1" },
      { egress: "responses-sdk", payloadVariant: "initial" },
    );
    expect(samples[0]?.historyProof).toEqual({
      seedBegin: true,
      seedMiddle: false,
      seedEnd: true,
      echoBegin: false,
      echoMiddle: true,
      echoEnd: false,
      dense: false,
      recall: false,
      continued: true,
      seedBound: false,
      parentMatchesSeed: false,
      stateless: false,
    });
    const owner = { sessionId: manager.getSessionId() };
    responsesPromptObserver.set(owner, (observation) => samples.push(observation));
    const routed = createResponsesPromptEgressObserver(owner, { messages: [] });
    for (const parent of ["resp_1", "resp_2", "resp_3", undefined]) {
      routed?.(
        { input: messages, previous_response_id: parent },
        { egress: "responses-sdk", payloadVariant: "initial" },
      );
    }
    expect(samples.slice(1).map((v) => v.historyProof?.parentMatchesSeed)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(JSON.stringify(samples).includes("resp_")).toBe(false);
  },
);
