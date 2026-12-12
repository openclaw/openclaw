import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import * as extraParamsRuntime from "../../agents/embedded-agent-runner/extra-params.js";
import { createOpenAIResponsesTransportStreamFn } from "../../agents/openai-transport-stream.js";
import { createPreparedAccountCatalogAccess } from "../../agents/prepared-model-runtime.catalog-auth.js";
import { sanitizeTranscriptMessageForStorage } from "../../config/sessions/session-accessor.sqlite-transcript-store.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createOpenAIFastModeWrapper,
  resolveOpenAIFastMode,
} from "../../llm/providers/stream-wrappers/openai.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { toWorkerInferenceContext } from "../../worker/embedded-agent-transcript.runtime.js";
import { toWorkerTranscriptMessage } from "../../worker/transcript-message.js";
import * as fixture from "./inference-runtime.test-support.js";
import { windowInitialMessages } from "./worker-turn-payload.js";

const { AUTH_MARKER, MODEL, PROVIDER, SESSION_ID, config, logicalModel, params, request, setup } =
  fixture;
const transport = vi.hoisted(() => ({
  requests: [] as Record<string, unknown>[],
  outputs: [] as Record<string, unknown>[][],
}));
vi.mock("openai", () => ({
  default: class {
    responses = {
      create: (payload: Record<string, unknown>) => {
        transport.requests.push(payload);
        return {
          withResponse: async () => ({
            response: new Response(null, { status: 200 }),
            data: (async function* () {
              const output = transport.outputs.shift() ?? [];
              for (const [output_index, item] of output.entries()) {
                yield { type: "response.output_item.added", output_index, item };
                yield { type: "response.output_item.done", output_index, item };
              }
              yield {
                type: "response.completed",
                response: {
                  id: "resp_worker_tier",
                  status: "completed",
                  service_tier: "priority",
                  output,
                  usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
                },
              };
            })(),
          }),
        };
      },
    };
  },
}));

async function complete(runtime: ReturnType<typeof setup>, input = request()) {
  await expect(runtime.executor(params(input, vi.fn()))).resolves.toMatchObject({ type: "done" });
}

function setupDirect(id = MODEL) {
  const applyStreamPolicy = extraParamsRuntime.applyExtraParamsToAgent;
  const endpoint = { api: "openai-responses" as const, baseUrl: "https://api.openai.com/v1" };
  const model = { ...logicalModel, ...endpoint, id };
  const openai = { ...endpoint, auth: "api-key" as const, apiKey: AUTH_MARKER, models: [] };
  const runtimeConfig: OpenClawConfig = {
    ...config,
    agents: {
      ...config.agents,
      defaults: { ...config.agents.defaults, models: { [`${PROVIDER}/${id}`]: {} } },
    },
    models: { providers: { openai } },
  };
  const accountCatalog = createPreparedAccountCatalogAccess(() => true, undefined, runtimeConfig);
  const pluginRegistry = createEmptyPluginRegistry();
  pluginRegistry.providers.push({
    pluginId: "worker-provider",
    source: "test",
    provider: {
      id: PROVIDER,
      label: "Worker provider",
      auth: [],
      createStreamFn: () => createOpenAIResponsesTransportStreamFn(),
      wrapStreamFn: ({ streamFn, extraParams }) =>
        createOpenAIFastModeWrapper(streamFn, resolveOpenAIFastMode(extraParams)),
    },
  });
  const entry = { sessionId: SESSION_ID, updatedAt: 1, fastMode: "ultrafast" as const };
  const runtime = setup(entry, { pluginRegistry, accountCatalog, config: runtimeConfig });
  fixture.useRealProviderPreparation(runtime, () => model);
  runtime.applyStreamPolicy.mockImplementation(applyStreamPolicy);
  transport.requests.length = 0;
  transport.outputs.length = 0;
  return { runtime, accountCatalog, model };
}

it("continues one Persistent worker deadline through a local tool result", async () => {
  const { runtime, model } = setupDirect("gpt-6.3-astra");
  const deadline = {
    type: "reasoning_deadline",
    id: "rd_1",
    deadline: "2026-12-12T12:00:00Z",
    reason: "activated",
  };
  transport.outputs.push([
    deadline,
    {
      type: "function_call",
      id: "fc_1",
      call_id: "call_lookup",
      name: "lookup",
      arguments: "{}",
      status: "completed",
    },
  ]);
  const input = request(model.id);
  input.options = {};
  const execution = params(input, vi.fn());
  await runtime.withPreparedInference(
    async () => {
      const first = await runtime.executePrepared(execution);
      assert(first.type === "done" && first.message.stopReason === "toolUse");
      const tool = first.message.content.find((part) => part.type === "toolCall");
      assert(tool);
      input.context.messages.push(first.message, {
        role: "toolResult",
        toolCallId: tool.id,
        toolName: tool.name,
        content: [{ type: "text", text: "42" }],
        isError: false,
        timestamp: 20,
      });
      await expect(runtime.executePrepared(execution)).resolves.toMatchObject({ type: "done" });
    },
    execution,
    "persistent",
  );
  expect(transport.requests).toHaveLength(2);
  for (const payload of transport.requests) {
    expect.soft(payload.tools).toContainEqual({ type: "clock" });
    expect(payload.reasoning).toEqual({ experimental: { persistent: { deadline: "24h" } } });
  }
  expect(transport.requests[1]?.input).toContainEqual(deadline);
  expect(transport.requests[1]?.input).toContainEqual({
    type: "function_call_output",
    call_id: "call_lookup",
    output: "42",
  });
});

it("reopens projected worker history with Persistent timing around encrypted reasoning", async () => {
  const { runtime, model } = setupDirect("gpt-6.3-astra");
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
  const reasoning = {
    type: "reasoning",
    summary: [],
    content: [],
    encrypted_content: "encrypted_1",
  };
  const clock = [
    { type: "clock_call", id: "cc_1", call_id: "time" },
    { type: "clock_call_output", id: "cco_1", call_id: "time", output: "2026-12-11T12:00:01Z" },
  ];
  const answer = {
    type: "message",
    role: "assistant",
    id: "msg_1",
    status: "completed",
    content: [{ type: "output_text", text: "Done", annotations: [] }],
  };
  transport.outputs.push([deadline, reminder, { ...reasoning, id: "rs_1" }, ...clock, answer]);
  const input = request(model.id);
  input.options = {};
  const first = params(input, vi.fn());
  const saved = await runtime.withPreparedInference(
    async (prepare) => {
      const result = await runtime.executePrepared(first);
      assert(result.type === "done");
      const projected = toWorkerTranscriptMessage(result.message, "transcript");
      assert(projected?.kind === "complete" && projected.message.role === "assistant");
      const message = prepare?.(projected.message, "Done") ?? projected.message;
      return JSON.stringify([
        ...input.context.messages,
        sanitizeTranscriptMessageForStorage(message),
      ]);
    },
    first,
    "persistent",
  );
  expect(runtime.releaseRuntime).toHaveBeenCalledOnce();
  const history: Parameters<typeof windowInitialMessages>[0] = JSON.parse(saved);
  const launch = windowInitialMessages(history);
  assert(launch.kind === "complete");
  const projected = toWorkerInferenceContext({
    messages: [
      ...launch.messages.filter((m) => m.role !== "custom"),
      { role: "user", content: "Follow-up", timestamp: 30 },
    ],
  });
  assert(projected.kind === "complete");
  const next = params({ ...input, turnId: "next", context: projected.context }, vi.fn());
  await runtime.withPreparedInference(
    async () => {
      await expect(runtime.executePrepared(next)).resolves.toMatchObject({ type: "done" });
    },
    next,
    "persistent",
    history,
  );
  expect(transport.requests[1]?.input).toEqual([
    expect.objectContaining({ role: "user" }),
    deadline,
    reminder,
    reasoning,
    ...clock,
    expect.objectContaining({ role: "assistant" }),
    expect.objectContaining({ role: "user" }),
  ]);
});

it("uses session speed and publishes a downgrade for a direct credential", async () => {
  const { runtime, accountCatalog, model } = setupDirect();
  const route = {
    identityKey: "direct:openai",
    modelId: MODEL,
    runtimeId: "openclaw",
    api: model.api,
    baseUrl: model.baseUrl,
  };
  await complete(runtime);
  expect(transport.requests[0]?.tools).not.toContainEqual({ type: "clock" });
  expect(transport.requests.at(-1)?.service_tier).toBe("ultrafast");
  expect(accountCatalog.readServiceTierObservations(route)).toEqual([
    { requestedTier: "ultrafast", responseTier: "priority" },
  ]);
  for (const fastMode of [false, true]) {
    runtime.readPromptCacheContext.mockReturnValue({ fastMode });
    const inferenceRequest = request();
    Object.assign(inferenceRequest.options, { fastMode: "ultrafast" });
    await complete(runtime, inferenceRequest);
    expect(transport.requests.at(-1)?.service_tier).toBe(fastMode ? "priority" : undefined);
  }
});

it("uses the shared Auto deadline across repeated worker inference requests", async () => {
  const runtime = setup({ sessionId: SESSION_ID, updatedAt: 1, fastMode: false });
  runtime.readPromptCacheContext.mockReturnValue({
    fastMode: "auto",
    fastModeStartedAtMs: 100,
    fastModeAutoOnSeconds: 1,
  });
  for (const [now, enabled] of [
    [1_000, true],
    [1_101, false],
  ] as const) {
    vi.setSystemTime(now);
    await complete(runtime);
    const fastMode = runtime.applyStreamPolicy.mock.calls.at(-1)?.[4]?.fastMode;
    assert(typeof fastMode === "function", "Auto mode must retain its elapsed-time policy");
    vi.setSystemTime(now);
    expect(fastMode()).toBe(enabled);
  }
});
