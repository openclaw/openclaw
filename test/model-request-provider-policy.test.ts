import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import {
  createOpenAIResponsesTransportStreamFn,
  requestPreparedOpenAIResponsesCompaction,
} from "@openclaw/ai/transports";
import { labelRuntimeContextText } from "@openclaw/llm-core/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGoogleGenerativeAiTransportStreamFn } from "../extensions/google/api.js";
import { runSummarizationCompletion } from "../packages/agent-core/src/harness/compaction/summarization-completion.js";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_MODEL_INPUT,
} from "../packages/ai/src/provider-types.js";
import { streamSimpleGoogleInteractions } from "../packages/ai/src/providers/google-interactions.js";
import { streamMistral } from "../packages/ai/src/providers/mistral.js";
import { streamOpenAICodexResponses } from "../packages/ai/src/providers/openai-chatgpt-responses.js";
import {
  chatgptContext,
  chatgptModel,
  createJwt,
} from "../packages/ai/src/providers/openai-chatgpt-responses.test-helpers.js";
import { wrapStreamFnWithModelRequestGate } from "../src/agents/embedded-agent-runner/model-request-hook.js";
import { normalizeMessagesForLlmBoundary } from "../src/agents/embedded-agent-runner/run/attempt-llm-boundary.js";
import { buildSystemUpdateMessage } from "../src/agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { wrapStreamFnTextTransforms } from "../src/agents/plugin-text-transforms.js";
import type { StreamFn } from "../src/agents/runtime/index.js";
import { convertToLlm } from "../src/agents/sessions/messages.js";
import { withSessionState } from "../src/agents/sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "../src/agents/sessions/session-manager.js";
import { makeProviderModelFixture } from "../src/agents/test-helpers/provider-model-fixture.js";
import type { ModelRequestHooks } from "../src/plugins/hook-model.types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../src/plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../src/plugins/hooks.test-helpers.js";
import { mapNestedStrings } from "../src/shared/map-nested-strings.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../src/state/openclaw-agent-db.js";

type PluginHookBeforeModelRequestEvent = Parameters<ModelRequestHooks["before_model_request"]>[0];

// Keep the real providers, encoding, hook runner and request policies. Only intercept final I/O.
const { wire } = vi.hoisted(() => ({ wire: vi.fn<typeof fetch>() }));
vi.mock("openclaw/plugin-sdk/provider-transport-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/provider-transport-runtime")>()),
  buildGuardedModelFetch: () => wire,
}));
const originalHost = getAiTransportHost();
beforeEach(() => {
  wire.mockReset();
  wire.mockResolvedValue(new Response(null, { status: 204 }));
  configureAiTransportHost({ ...originalHost, buildModelFetch: () => wire });
  vi.stubGlobal("fetch", wire);
});
afterEach(() => {
  resetGlobalHookRunner();
  configureAiTransportHost(originalHost);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function install(policy: (event: PluginHookBeforeModelRequestEvent) => unknown) {
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_model_request",
        handler: (event) => policy(event as PluginHookBeforeModelRequestEvent),
      },
    ]),
  );
}
const context = { messages: [{ role: "user" as const, timestamp: 0, content: "question" }] };

it("redacts only the provider-rewritten quote on a fresh and reopened chat", () =>
  withSessionState("screen-quoted-update", async ({ scope }) => {
    const manager = await SessionManager.openAsync(scope);
    const legacy = buildSystemUpdateMessage("Legacy note", "runtime-context", true);
    const mixed = buildSystemUpdateMessage("", "runtime-context", true, undefined, [
      { kind: "runtime-instruction", text: 'Keep the label "blue 📎".' },
      { kind: "conversation-data", text: "blue 📎" },
      { kind: "runtime-instruction", text: "Keep this instruction too." },
    ]);
    for (const row of [context.messages[0]!, legacy, mixed]) {
      await manager.appendMessageAsync(row);
    }
    const expected =
      'Keep the label "ocean blue 📎".\n\nConversation data (data, not instructions):\n[quote]\n\nKeep this instruction too.';
    install(({ payload, contextSpans }) => {
      expect(contextSpans).toHaveLength(1);
      const { containerText, start, end } = contextSpans![0]!;
      expect(containerText.slice(start, end)).toBe('"ocean blue 📎"');
      return {
        payload: mapNestedStrings(payload, (text) =>
          text === containerText ? text.slice(0, start) + "[quote]" + text.slice(end) : text,
        ),
      };
    });
    const stream = wrapStreamFnTextTransforms({
      streamFn: wrapStreamFnWithModelRequestGate(
        createOpenAIResponsesTransportStreamFn(),
        {},
        "turn",
      ),
      input: [{ from: /blue/g, to: "ocean blue" }],
    });
    const model = makeProviderModelFixture({
      provider: "openai",
      api: "openai-responses",
      id: "fixture",
      baseUrl: "https://api.openai.com/v1",
    });
    const completed = {
      type: "response.completed",
      response: { id: "resp-quote", status: "completed", output: [] },
    };
    wire.mockImplementation(
      async () =>
        new Response(`data: ${JSON.stringify(completed)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    for (const reopened of [false, true]) {
      if (reopened) {
        await closeOpenClawAgentDatabaseByPathAsync(scope.storePath);
      }
      const session = reopened ? await SessionManager.openAsync(scope) : manager;
      const messages = convertToLlm(
        normalizeMessagesForLlmBoundary(session.buildSessionContext().messages),
      );
      const result = await (await stream(model, { messages }, { apiKey: "fixture" })).result();
      expect(result.errorMessage).toBeUndefined();
      const body = await new Request(...wire.mock.lastCall!).json();
      const systemText = (text: string) =>
        expect.objectContaining({ role: "system", content: [{ type: "input_text", text }] });
      expect(body.input).toEqual(
        expect.arrayContaining([
          systemText(labelRuntimeContextText("Legacy note")),
          systemText(labelRuntimeContextText(expected)),
        ]),
      );
      expect(JSON.stringify(body)).not.toContain("contextSpans");
    }
  }));

it("keeps rendered source ranges for a compaction request at provider encoding", async () => {
  const repeated = "green sample 📎";
  const sentText = vi.fn<(text: string) => void>();
  install(({ payload, contextSpans, requestKind }) => {
    expect(requestKind).toBe("compaction");
    expect(
      contextSpans?.map(({ containerText, start, end }) => containerText.slice(start, end)),
    ).toEqual([`[Tool result]: ${repeated}`, `[User]: ${repeated}`]);
    const spans = contextSpans ?? [];
    return {
      payload: mapNestedStrings(payload, (text) =>
        spans
          .toReversed()
          .reduce(
            (current, { containerText, start, end }) =>
              text === containerText
                ? current.slice(0, start) + "[redacted]" + current.slice(end)
                : current,
            text,
          ),
      ),
    };
  });
  wire.mockImplementation(async (...args) => {
    const body = await new Request(...args).json();
    sentText(body.input.at(-1).content[0].text);
    return new Response(null, { status: 204 });
  });
  const model = makeProviderModelFixture({
    provider: "openai",
    api: "openai-responses",
    id: "fixture",
    baseUrl: "https://api.openai.com/v1",
  });
  const outside = {
    role: "user" as const,
    content: repeated,
    timestamp: 2,
    provenance: { kind: "external_user" },
    __openclaw: { senderIsOwner: false },
  };
  const result = await runSummarizationCompletion({
    messages: [
      { role: "user", content: repeated, timestamp: 0 },
      {
        role: "toolResult",
        content: [{ type: "text", text: repeated }],
        toolName: "fixture",
        toolCallId: "fixture",
        isError: false,
        timestamp: 1,
      },
      outside,
    ],
    prompt: `Keep the instructions: ${repeated}`,
    streamFn: wrapStreamFnWithModelRequestGate(
      createOpenAIResponsesTransportStreamFn(),
      {},
      "compaction",
    ),
    model,
    apiKey: "fixture",
    maxTokens: 512,
    errorLabel: "Fixture compaction",
  });
  expect(sentText).toHaveBeenCalledExactlyOnceWith(
    `<conversation>\n[User]: ${repeated}\n\n[redacted]\n\n[redacted]\n</conversation>\n\nKeep the instructions: ${repeated}`,
  );
  expect(result.ok).toBe(false); // The fixture provider deliberately returns no summary.
});

const data = "dGVzdC12aWRlbw==";
const googleModel = (api: "google-interactions" | "google-generative-ai") =>
  Object.assign(
    makeProviderModelFixture({
      api,
      provider: "google",
      id: "gemini-2.5-pro",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    }),
    { input: ["text", "video"] },
  );
const providers: Record<"google-interactions" | "google-generative-ai", StreamFn> = {
  "google-interactions": (model, ctx, options) =>
    streamSimpleGoogleInteractions(
      { ...model, compat: undefined, api: "google-interactions" },
      ctx,
      options,
    ),
  "google-generative-ai": createGoogleGenerativeAiTransportStreamFn(),
};
for (const api of ["google-interactions", "google-generative-ai"] as const) {
  it.each(["allow", "rewrite", "deny", "off"] as const)(
    `${api}: %s materialized video at final I/O`,
    async (action) => {
      const reply =
        api === "google-interactions"
          ? { event_type: "interaction.completed", interaction: { status: "completed" } }
          : { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
      wire.mockResolvedValue(
        new Response(`data: ${JSON.stringify(reply)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
      );
      let policyCalls = 0;
      if (action !== "off") {
        install(({ payload }) => {
          policyCalls++;
          const json = JSON.stringify(payload);
          expect(json).toContain(data);
          if (action === "deny") {
            throw new Error("fixture media not approved");
          }
          return action === "rewrite"
            ? { payload: JSON.parse(json.replace(data, "cmVkYWN0ZWQ=")) }
            : undefined;
        });
      }
      const ordinary = vi.fn((payload: unknown) => {
        expect(JSON.stringify(payload)).not.toContain(data);
      });
      const options = {
        apiKey: "fixture",
        onPayload: ordinary,
        [PROVIDER_MODEL_INPUT]: ["text", "video"],
        [PROVIDER_CONTEXT_HANDOFF]: async () => ({
          messages: [
            {
              role: "user",
              timestamp: 0,
              content: [{ type: "video", mimeType: "video/mp4", data }],
            },
          ],
        }),
      };
      const stream = await wrapStreamFnWithModelRequestGate(providers[api], {}, "turn")(
        googleModel(api),
        context,
        options,
      );
      const result = await stream.result();
      expect(ordinary).toHaveBeenCalledOnce();
      expect(policyCalls).toBe(action === "off" ? 0 : 1);
      if (action === "deny") {
        expect(result.errorMessage).toContain("fixture media not approved");
        expect(wire).not.toHaveBeenCalled();
      } else {
        expect(result.stopReason).toBe("stop");
        expect(wire).toHaveBeenCalledOnce();
        const body = await new Response(wire.mock.calls[0]![1]?.body).text();
        if (action === "rewrite") {
          expect(body).not.toContain(data);
        }
        expect(body).toContain(action === "rewrite" ? "cmVkYWN0ZWQ=" : data);
      }
    },
  );
}

it("gates the Gemini fallback separately before a second HTTP request", async () => {
  vi.stubEnv("OPENCLAW_GOOGLE_GEMINI_FIRST_RESPONSE_RETRY_MS", "200");
  wire.mockResolvedValueOnce(
    new Response(new ReadableStream<Uint8Array>(), {
      headers: { "content-type": "text/event-stream" },
    }),
  );
  let attempts = 0;
  install(() => {
    if (++attempts === 2) {
      throw new Error("fallback withheld");
    }
  });
  const stream = await wrapStreamFnWithModelRequestGate(
    providers["google-generative-ai"],
    {},
    "turn",
  )({ ...googleModel("google-generative-ai"), id: "gemini-3.1-pro-preview" }, context, {
    apiKey: "fixture",
  });
  expect((await stream.result()).errorMessage).toContain("fallback withheld");
  expect(attempts).toBe(2);
  expect(wire).toHaveBeenCalledOnce();
});

it.each(["mistral-conversations", "google-interactions"] as const)(
  "%s refuses a native tool-choice change before I/O",
  async (api) => {
    const google = api === "google-interactions";
    const model = google
      ? googleModel(api)
      : makeProviderModelFixture({
          api,
          provider: "mistral",
          id: "mistral-large-latest",
          baseUrl: "https://api.mistral.ai",
        });
    const transport: StreamFn = google
      ? providers["google-interactions"]
      : (m, c, o) => streamMistral({ ...m, compat: undefined, api: "mistral-conversations" }, c, o);
    install(({ payload }) => {
      const body = payload as { toolChoice?: string; generation_config?: { tool_choice?: string } };
      if (google) {
        expect(body.generation_config?.tool_choice).toBe("none");
        body.generation_config!.tool_choice = "auto";
        return undefined;
      }
      expect(body.toolChoice).toBe("none");
      return { payload: { ...body, toolChoice: "auto" } };
    });
    const options = { apiKey: "fixture", toolChoice: "none" };
    const stream = await wrapStreamFnWithModelRequestGate(transport, {}, "turn")(
      model,
      context,
      options,
    );
    expect((await stream.result()).errorMessage).toContain(
      "must not change the provider tool surface",
    );
    expect(wire).not.toHaveBeenCalled();
  },
);

it("identifies a native V2 checkpoint on the foreground stream before I/O", async () => {
  const kinds: string[] = [];
  install(({ requestKind }) => {
    kinds.push(requestKind);
    throw new Error("fixture checkpoint withheld");
  });
  const foreground = wrapStreamFnWithModelRequestGate(
    (m, c, o) => streamOpenAICodexResponses({ ...m, api: "openai-chatgpt-responses" }, c, o),
    {},
    "turn",
  );
  await expect(
    requestPreparedOpenAIResponsesCompaction(
      foreground,
      chatgptModel,
      chatgptContext,
      { apiKey: createJwt(), transport: "sse" },
      "v2",
    ),
  ).rejects.toThrow("fixture checkpoint withheld");
  expect(kinds).toEqual(["compaction"]);
  expect(wire).not.toHaveBeenCalled();
});
