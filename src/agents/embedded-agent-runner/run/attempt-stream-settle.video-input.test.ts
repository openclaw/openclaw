import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { resolveProviderContext, type ProviderContext } from "@openclaw/ai/provider-types";
import { expect, it, vi } from "vitest";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
import { getMediaDir } from "../../../media/store.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../../plugins/provider-hook-runtime.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import {
  model as configuredModel,
  providerConfig,
} from "../../model-catalog-fixtures.test-support.js";
import type { StreamFn } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  createAutoCompactionSettings,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { createVideoViewTool } from "../../tools/video-view-tool.js";
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";

const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-execution-phase.test-support.js"),
);

// Catalog rows and plugin hooks can put "video" on a runtime model whatever its API can send.
it.each([
  { api: "openai-responses", declared: ["text", "image", "audio", "video"], native: false },
  { api: "openai-responses", declared: ["text", "image", "video"], native: false },
  { api: "openai-completions", declared: ["text", "image", "audio", "video"], native: true },
] as const)(
  "follows what $api can send for a model declaring $declared",
  async ({ api, declared, native }) => {
    await withOpenClawTestState({ label: "provider-video-input" }, async (testState) => {
      const clip = Buffer.from("0000001c6674797069736f6d0000000069736f6d0000000000000000", "hex");
      await mkdir(path.join(getMediaDir(), "inbound"), { recursive: true });
      await writeFile(path.join(getMediaDir(), "inbound", "declared.mp4"), clip);
      let provider: ProviderContext | undefined;
      const providerStream: StreamFn = async (_model, context, options) => {
        provider = await resolveProviderContext(context, options);
        return createAssistantResultStream(createAssistant(model, "ok"));
      };
      const runtimeHandle: ProviderRuntimePluginHandle = {
        provider: testModel.provider,
        plugin: {
          id: testModel.provider,
          label: "Test",
          auth: [],
          createStreamFn: () => providerStream,
        },
      };
      const model = attachModelProviderRuntimePluginHandle(
        { ...testModel, api, input: [...declared] as typeof testModel.input },
        runtimeHandle,
      );
      const fixture = await createFixture({ exerciseTerminalMerges: false });
      Object.assign(fixture.input.attempt, {
        config: providerConfig(model.provider, {
          api,
          baseUrl: model.baseUrl,
          models: [configuredModel(model.id, model.name, { input: [...declared] })],
        }),
        model,
        modelId: model.id,
        provider: model.provider,
        resolvedApiKey: "test-key",
        workspaceDir: testState.workspaceDir,
        runtimePlan: { auth: {}, transport: { resolveExtraParams: () => ({}) } },
      });
      const session = fixture.input.prepared.sessionRuntime.agentSession.activeSession;
      bindStreamLlmRuntime(session.agent.streamFn!, defaultLlmRuntime);
      await prepareEmbeddedAttemptTransport({
        attempt: fixture.input.attempt,
        session,
        settingsManager: createAutoCompactionSettings(),
        providerThinkingLevel: undefined,
        sessionAgentId: "main",
        workspaceDir: testState.workspaceDir,
        workspaceOnly: true,
        agentDir: testState.agentDir(),
        abortSignal: fixture.input.runAbortController.signal,
        getProviderRuntimeHandle: () => runtimeHandle,
        sandboxSessionKey: "agent:main:main",
        codeModeControlsEnabled: false,
        preparedRequesterPolicy: undefined,
        providerPromptState: { state: {}, effectiveContextTokenBudget: 32_768 },
      });
      const message = {
        role: "user" as const,
        content: "inspect",
        timestamp: 1,
        __openclaw: {
          mediaSourceRecorded: true,
          media: [{ url: "media://inbound/declared.mp4", contentType: "video/mp4" }],
        },
      };
      const tools = [createVideoViewTool(fixture.input.runAbortController.signal)];
      await (await session.agent.streamFn!(model, { messages: [message], tools }, {})).result();

      expect(provider?.messages[0]?.content).toContainEqual(
        native
          ? { type: "video", data: clip.toString("base64"), mimeType: "video/mp4" }
          : { type: "text", text: expect.stringMatching(/video_view.*source_ref=/) },
      );
      expect(JSON.stringify(provider?.messages).includes("source_ref=")).toBe(!native);
    });
  },
);
