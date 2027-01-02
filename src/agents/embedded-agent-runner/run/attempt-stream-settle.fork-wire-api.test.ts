import { describe, expect, it, vi } from "vitest";
import type { ProviderRuntimePluginHandle } from "../../../plugins/provider-hook-runtime.js";
import type { StreamFn } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { withPreparedEmbeddedAttemptTransport } from "./attempt-stream-settle.test-support.js";

describe("prepareEmbeddedAttemptTransport wire-API fork finalization", () => {
  it("uses the transport wire API for tool-free fork tool_choice when a provider adapts openai-completions to anthropic-messages", async () => {
    let sentPayload: Record<string, unknown> | undefined;
    const providerStream = vi.fn<StreamFn>(async (model, _context, options) => {
      const wireModel = { ...model, api: "anthropic-messages" as const };
      const payload: Record<string, unknown> = {
        model: wireModel.id,
        messages: [
          { role: "user", content: "Parent turn" },
          { role: "user", content: "Review this turn" },
        ],
        tools: [{ name: "exec", input_schema: { type: "object" } }],
      };
      const result = await options?.onPayload?.(payload, wireModel);
      sentPayload = (result ?? payload) as Record<string, unknown>;
      return createAssistantResultStream(createAssistant(wireModel, "ok"));
    });
    const runtimeHandle: ProviderRuntimePluginHandle = {
      provider: "lmstudio",
      plugin: {
        id: "lmstudio",
        label: "LM Studio fixture",
        auth: [],
        createStreamFn: () => providerStream,
      },
    };
    const catalogModel = {
      ...testModel,
      provider: "lmstudio",
      id: "local-fixture",
      api: "openai-completions" as const,
      baseUrl: "http://127.0.0.1:1234/v1",
    };

    await withPreparedEmbeddedAttemptTransport(
      {
        label: "fork-wire-api",
        model: catalogModel,
        runtimeHandle,
        attemptOverrides: {
          resolvedApiKey: "lmstudio-local",
          toolExecutionAllow: [],
          sessionForkRequest: {
            ownOutputLimit: false,
            preparedRequestApi: "anthropic-messages" as const,
            preparedRequest: {
              model: catalogModel.id,
              system: "Stable parent prompt",
              messages: [{ role: "user", content: "Parent turn" }],
              tools: [{ name: "exec", input_schema: { type: "object" } }],
            },
          },
        },
      },
      async ({ model, session }) => {
        await (
          await session.agent.streamFn!(model, { messages: [] }, { sessionId: "fork-session" })
        ).result();
      },
    );

    expect(providerStream).toHaveBeenCalledOnce();
    expect(sentPayload?.system).toBe("Stable parent prompt");
    expect(sentPayload?.tool_choice).toEqual({ type: "none" });
  });
});
