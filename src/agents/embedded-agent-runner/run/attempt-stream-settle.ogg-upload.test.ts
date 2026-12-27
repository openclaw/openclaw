import fs from "node:fs/promises";
import path from "node:path";
import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { resolveProviderContext, type ProviderContext } from "@openclaw/ai/provider-types";
import { describe, expect, it, vi } from "vitest";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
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
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";

const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-execution-phase.test-support.js"),
);

const MiB = 1024 * 1024;

/** Sends one captioned turn of path-backed Ogg uploads and returns the provider's content. */
async function send(params: {
  ogg: boolean;
  sizes: number[];
  transcribe: boolean;
  missingWav?: boolean;
}) {
  return await withOpenClawTestState({ label: "ogg-upload" }, async (state) => {
    const media = await Promise.all(
      params.sizes.map(async (size, index) => {
        const file = path.join(
          state.workspaceDir,
          `note-${index}.${params.missingWav ? "wav" : "ogg"}`,
        );
        if (!params.missingWav) {
          await fs.writeFile(file, Buffer.alloc(size, index + 1));
        }
        return {
          path: file,
          contentType: params.missingWav ? "audio/wav" : "audio/ogg",
          nativeAudio: true as const,
          audioUpload: true as const,
        };
      }),
    );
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
      {
        ...testModel,
        api: "openai-responses" as const,
        input: ["text" as const],
        ...(params.ogg ? { mediaInput: { audio: { ogg: true } } } : {}),
      },
      runtimeHandle,
    );
    const fixture = await createFixture({ exerciseTerminalMerges: false });
    Object.assign(fixture.input.attempt, {
      config: {
        ...providerConfig(model.provider, {
          api: "openai-responses",
          baseUrl: model.baseUrl,
          models: [configuredModel(model.id, model.name, { input: ["text", "audio"] })],
        }),
        tools: {
          media: params.transcribe
            ? {
                models: [
                  {
                    type: "cli" as const,
                    command: "printf",
                    args: ["spoken words"],
                    capabilities: ["audio" as const],
                  },
                ],
              }
            : { audio: { enabled: false } },
        },
      },
      model,
      modelId: model.id,
      provider: model.provider,
      resolvedApiKey: "test-key",
      workspaceDir: state.workspaceDir,
      runtimePlan: { auth: {}, transport: { resolveExtraParams: () => ({}) } },
      media,
    });
    const session = fixture.input.prepared.sessionRuntime.agentSession.activeSession;
    bindStreamLlmRuntime(session.agent.streamFn!, defaultLlmRuntime);
    await prepareEmbeddedAttemptTransport({
      attempt: fixture.input.attempt,
      session,
      settingsManager: createAutoCompactionSettings(),
      providerThinkingLevel: undefined,
      sessionAgentId: "main",
      workspaceDir: state.workspaceDir,
      workspaceOnly: true,
      agentDir: state.agentDir(),
      abortSignal: fixture.input.runAbortController.signal,
      getProviderRuntimeHandle: () => runtimeHandle,
      sandboxSessionKey: "agent:main:main",
      codeModeControlsEnabled: false,
      preparedRequesterPolicy: undefined,
      providerPromptState: { state: {}, effectiveContextTokenBudget: 32_768 },
    });
    const message = {
      role: "user" as const,
      content: "caption text",
      timestamp: 1,
      __openclaw: { media },
    };
    await (await session.agent.streamFn!(model, { messages: [message] }, {})).result();
    const content = provider?.messages[0]?.content;
    const blocks = Array.isArray(content) ? content : [];
    const texts = blocks.flatMap((block) => (block.type === "text" ? [block.text] : []));
    return {
      texts,
      audio: blocks.filter((block) => block.type === "audio").length,
      leaksPath: texts.some((text) => text.includes(state.workspaceDir) || text.includes(".ogg")),
    };
  });
}

describe("path-backed Ogg uploads at the provider handoff", () => {
  it("does not change the missing WAV error on an Ogg-enabled route", async () => {
    await expect(
      send({ ogg: true, sizes: [1], transcribe: false, missingWav: true }),
    ).rejects.toThrow("Attach the original audio file again");
  });

  it.each([
    { transcribe: true, expected: /spoken words/ },
    { transcribe: false, expected: /audio omitted/ },
  ])("keeps a late fallback visible (transcription: $transcribe)", async (input) => {
    const sent = await send({ ogg: false, sizes: [4096], transcribe: input.transcribe });
    expect(sent.texts).toEqual(["caption text", expect.stringMatching(input.expected)]);
    expect(sent).toMatchObject({ audio: 0, leaksPath: false });
  });

  it.each([
    { name: "one oversized clip", sizes: [17 * MiB], audio: 0 },
    { name: "clips that only exceed the limit together", sizes: [9 * MiB, 9 * MiB], audio: 1 },
  ])("still replies to the caption with $name", async ({ sizes, audio }) => {
    const sent = await send({ ogg: true, sizes, transcribe: false });
    expect(sent.texts).toEqual(["caption text", expect.stringMatching(/audio omitted/)]);
    expect(sent).toMatchObject({ audio, leaksPath: false });
  });
});
