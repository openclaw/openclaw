import fs from "node:fs/promises";
import path from "node:path";
import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { resolveProviderContext, type ProviderContext } from "@openclaw/ai/provider-types";
import { describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../../test/helpers/image-fixtures.js";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
import { MAX_NATIVE_AUDIO_BYTES, readPersistedMediaFacts } from "../../../media/media-facts.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../../plugins/provider-hook-runtime.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import type { StreamFn } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  createAutoCompactionSettings,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";

// Register the shared module mocks before importing any runtime dependency.
const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-execution-phase.test-support.js"),
);

registerAgentSessionLoopTestLifecycle();

describe("embedded provider image handoff", () => {
  it("keeps images within the configured imageMaxDimensionPx", async () => {
    await withOpenClawTestState({ label: "provider-image-limits" }, async (testState) => {
      const image = createSolidPngBuffer(1600, 8, { r: 0, g: 0, b: 255 });
      const imagePath = path.join(testState.workspaceDir, "wide.png");
      await fs.writeFile(imagePath, image);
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
        { ...testModel, input: ["text" as const, "image" as const] },
        runtimeHandle,
      );
      const fixture = await createFixture({ exerciseTerminalMerges: false });
      Object.assign(fixture.input.attempt, {
        config: { agents: { defaults: { imageMaxDimensionPx: 2400 } } },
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
        providerPromptState: { state: {}, effectiveContextTokenBudget: 32_768 },
      });
      const message = {
        role: "user" as const,
        content: "describe the attachment",
        timestamp: 1,
        __openclaw: { media: [{ path: imagePath, contentType: "image/png" }] },
      };
      await (await session.agent.streamFn!(model, { messages: [message] }, {})).result();

      expect(provider?.messages[0]?.content).toContainEqual({
        type: "image",
        data: image.toString("base64"),
        mimeType: "image/png",
      });
    });
  });
});

it("reserves the original voice clip's provider budget across an accepted text steer", async () => {
  await withOpenClawTestState({ label: "provider-audio-steering" }, async (state) => {
    const wav = Buffer.from(
      "524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000",
      "hex",
    );
    const inboundDir = state.statePath("media", "inbound");
    await fs.mkdir(inboundDir, { recursive: true });
    const historicalPath = path.join(inboundDir, "earlier.wav");
    await fs.writeFile(historicalPath, wav);
    await fs.truncate(historicalPath, MAX_NATIVE_AUDIO_BYTES);
    await fs.writeFile(path.join(inboundDir, "current.wav"), wav);
    const manager = SessionManager.inMemory(state.workspaceDir);
    const history = {
      role: "user" as const,
      content: "Earlier clip",
      timestamp: 1,
      __openclaw: {
        media: [
          {
            url: "media://inbound/earlier.wav",
            contentType: "audio/wav",
            sizeBytes: MAX_NATIVE_AUDIO_BYTES,
            nativeAudio: true,
          },
        ],
      },
    };
    const current = createUserTurnTranscriptRecorder({
      input: {
        text: "Listen to this clip",
        timestamp: 2,
        idempotencyKey: "current-clip",
        media: [
          {
            url: "media://inbound/current.wav",
            contentType: "audio/wav",
            sizeBytes: wav.length,
            nativeAudio: true,
          },
        ],
      },
      target: () => undefined,
    });
    const original = await current.resolveMessage();
    if (!original) {
      throw new Error("Expected a recorded voice clip");
    }
    await manager.appendMessageAsync(history);
    await manager.appendMessageAsync(createAssistant(testModel, "Heard the earlier clip."));
    await manager.appendMessageAsync(original);

    const requests: ProviderContext[] = [];
    const providerStream: StreamFn = async (model, context, options) => {
      requests.push(await resolveProviderContext(context, options));
      const first = requests.length === 1;
      return createAssistantResultStream(
        createAssistant(
          model,
          first ? [{ type: "toolCall", id: "work-1", name: "work", arguments: {} }] : "Done",
          first ? "toolUse" : "stop",
        ),
      );
    };
    const runtimeHandle: ProviderRuntimePluginHandle = {
      provider: "google",
      plugin: { id: "google", label: "Test", auth: [], createStreamFn: () => providerStream },
    };
    const model = attachModelProviderRuntimePluginHandle(
      {
        ...testModel,
        api: "google-interactions",
        provider: "google",
        id: "gemini-3.1-flash-lite",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        reasoning: false,
      },
      runtimeHandle,
    );
    const sessionFixture = await createTestSession({
      sessionManager: manager,
      model,
      customTools: [
        {
          ...createStubTool("work"),
          execute: async () => {
            await sessionFixture.session.steer("Focus on the ending");
            return { content: [{ type: "text", text: "Work done" }], details: {} };
          },
        },
      ],
    });
    const fixture = await createFixture({ exerciseTerminalMerges: false });
    const { attempt } = fixture.input;
    Object.assign(attempt, {
      model,
      modelId: model.id,
      provider: model.provider,
      resolvedApiKey: "test-key",
      workspaceDir: state.workspaceDir,
      userTurnTranscriptRecorder: current,
      media: readPersistedMediaFacts(original),
      runtimePlan: { auth: {}, transport: { resolveExtraParams: () => ({}) } },
    });
    const { session, settingsManager } = sessionFixture;
    bindStreamLlmRuntime(session.agent.streamFn!, defaultLlmRuntime);
    await prepareEmbeddedAttemptTransport({
      attempt,
      session,
      settingsManager,
      providerThinkingLevel: undefined,
      sessionAgentId: "main",
      workspaceDir: state.workspaceDir,
      workspaceOnly: true,
      agentDir: state.agentDir(),
      abortSignal: fixture.input.runAbortController.signal,
      getProviderRuntimeHandle: () => runtimeHandle,
      sandboxSessionKey: "agent:main:main",
      codeModeControlsEnabled: false,
      providerPromptState: { state: {}, effectiveContextTokenBudget: 32_768 },
    });
    await session.prompt("Listen to this clip", {
      persistedUserIdempotencyKey: original.idempotencyKey,
    });

    expect(requests).toHaveLength(2);
    const clips = requests.map((request) =>
      request.messages.find(
        (message) =>
          message.role === "user" &&
          Array.isArray(message.content) &&
          message.content.some(
            (part) => part.type === "text" && part.text === "Listen to this clip",
          ),
      ),
    );
    for (const clip of clips) {
      expect(clip?.content).toEqual([
        { type: "text", text: "Listen to this clip" },
        { type: "audio", data: wav.toString("base64"), mimeType: "audio/wav" },
      ]);
    }
    expect(
      requests.map((request) => request.messages[request.requiredAudioMessageIndex ?? -1]),
    ).toEqual(clips);
    expect(requests[1]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "Focus on the ending" }],
    });
  });
});
