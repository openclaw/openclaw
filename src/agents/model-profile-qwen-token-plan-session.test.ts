import { createAiTransportHost, getAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { streamSimpleOpenAICompletions } from "@openclaw/ai/internal/openai";
import { assert, beforeAll, expect, it } from "vitest";
import { expectedProfileThinking } from "../../test/helpers/expected-thinking-selection.js";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import {
  resolveProviderThinkingLevel,
  resolveThinkingSelectionForModel,
} from "../auto-reply/thinking.js";
import type { ProviderThinkingRegistry } from "../plugins/provider-thinking.types.js";
import type { ProviderPlugin } from "../plugins/types.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../test-utils/plugin-registration.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import { prepareThinkingProfileFixture } from "./model-profile-thinking.test-support.js";
import {
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "./sessions/agent-session-loop-correctness.test-support.js";
import { completionChunk } from "./simple-completion.test-support.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const provider = "qwen-token-plan";
const modelId = "deepseek-v4-pro";
const wireModelId = "proxy/selected-deepseek";
let tokenPlan: ProviderPlugin;
let providerPolicySource: ProviderThinkingRegistry;

registerAgentSessionLoopTestLifecycle();

beforeAll(async () => {
  const plugin = await loadBundledProviderPlugin("qwen");
  const { providers } = await registerProviderPlugin({ plugin, id: "qwen", name: "Qwen" });
  tokenPlan = requireRegisteredProvider(providers, provider);
  providerPolicySource = { providers: providers.map((entry) => ({ provider: entry })) };
});

it.each([
  { requested: "high", mapped: false, effective: "high" },
  { requested: "high", mapped: true, effective: "high" },
  { requested: "max", mapped: false, effective: "high" },
  { requested: "max", mapped: true, effective: "max" },
] as const)(
  "records and sends $effective for DeepSeek V4 Pro profile $requested with max mapped=$mapped",
  async ({ requested, mapped, effective }) => {
    const row = {
      provider,
      id: wireModelId,
      api: "openai-completions",
      baseUrl: "https://example.test/v1",
      reasoning: true,
      ...(mapped ? { thinkingLevelMap: { max: "max" } } : {}),
    } as const;
    const model = makeProviderModelFixture<"openai-completions">(row);
    const route = { provider, modelId, wireModelId };
    const preparedModelProfile =
      requested === "high"
        ? prepareCandidateModelProfile({ ...route, runtime: "openclaw" })
        : prepareThinkingProfileFixture({ ...route, level: requested });
    if (requested === "high") {
      expect(preparedModelProfile.modelProfile.resolved.profileId).toBe(
        "openclaw/qwen-token-plan-deepseek-v4-pro",
      );
    }
    const selection = resolveThinkingSelectionForModel({
      provider,
      model: modelId,
      agentRuntime: "openclaw",
      providerPolicySource,
      preparedModelProfile,
      catalogResolver: () => row,
    });
    expect(selection).toStrictEqual(expectedProfileThinking(requested, requested, true));
    const thinkingLevel = resolveProviderThinkingLevel({
      provider,
      model: modelId,
      level: selection.level,
    });
    assert(thinkingLevel === requested);

    const requests: Request[] = [];
    streamMocks.streamSimple.mockImplementation((wireModel, context, options) => {
      assert(wireModel.api === row.api);
      const host = createAiTransportHost({
        ...getAiTransportHost(),
        buildModelFetch: () => async (input, init) => {
          requests.push(new Request(input, init));
          return new Response(completionChunk("ok", wireModel.id), {
            headers: { "content-type": "text/event-stream" },
          });
        },
      });
      return runWithAiTransportHost(host, () =>
        streamSimpleOpenAICompletions({ ...wireModel, api: row.api }, context, options),
      );
    });
    const { session, sessionManager } = await createTestSession({ model, thinkingLevel });
    const wrapped = tokenPlan.wrapStreamFn?.({
      provider,
      modelId,
      model,
      thinkingLevel,
      streamFn: session.agent.streamFn,
    });
    assert(wrapped);
    session.agent.streamFn = wrapped;
    await session.prompt("hello");

    expect(session.thinkingLevel).toBe(effective);
    expect(
      sessionManager
        .getEntries()
        .filter((entry) => entry.type === "thinking_level_change")
        .map((entry) => entry.thinkingLevel),
    ).toEqual([effective]);
    expect(session.agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
    });
    expect(streamMocks.streamSimple.mock.calls.map((call) => call[2]?.reasoning)).toEqual([
      effective,
    ]);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    assert(request);
    expect(request.method).toBe("POST");
    expect(request.url).toBe(`${row.baseUrl}/chat/completions`);
    const body: unknown = await request.json();
    expect(body).toMatchObject({
      model: wireModelId,
      enable_thinking: true,
      reasoning_effort: effective,
    });
    expect(body).not.toHaveProperty("thinking");
  },
);
