import fs from "node:fs/promises";
import path from "node:path";
import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import {
  PROVIDER_MODEL_INPUT,
  resolveProviderContext,
  type ProviderContext,
  type ProviderStreamOptions,
} from "@openclaw/ai/provider-types";
import type { AudioContent } from "openclaw/plugin-sdk/llm";
import { describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../../test/helpers/image-fixtures.js";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../../plugins/provider-hook-runtime.js";
import {
  readUnsentTurnRecordings,
  trackSteeredRecording,
} from "../../../sessions/reply-operation-steered-input.js";
import { createReplyOperation } from "../../../sessions/session-controller.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import {
  createSqliteTranscriptTarget,
  readTranscriptMessages,
} from "../../../sessions/user-turn-transcript.test-support.js";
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

describe("embedded provider image handoff", () => {
  it("keeps image limits and forwards declared Responses audio in a mixed turn", async () => {
    await withOpenClawTestState({ label: "provider-image-limits" }, async (testState) => {
      const image = createSolidPngBuffer(1600, 8, { r: 0, g: 0, b: 255 });
      const imagePath = path.join(testState.workspaceDir, "wide.png");
      await fs.writeFile(imagePath, image);
      const audioPath = path.join(testState.workspaceDir, "clip.wav");
      const audio = Buffer.from(
        "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
        "hex",
      );
      await fs.writeFile(audioPath, audio);
      let provider: ProviderContext | undefined;
      let rawContent: unknown;
      let providerOptions: ProviderStreamOptions | undefined;
      const providerStream: StreamFn = async (_model, context, options) => {
        rawContent = context.messages[0]?.content;
        providerOptions = options;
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
        config: {
          ...providerConfig(model.provider, {
            api: "openai-responses",
            baseUrl: model.baseUrl,
            models: [configuredModel(model.id, model.name, { input: ["text", "image", "audio"] })],
          }),
          agents: { defaults: { imageMaxDimensionPx: 2400 } },
        },
        model,
        modelId: model.id,
        provider: model.provider,
        resolvedApiKey: "test-key",
        workspaceDir: testState.workspaceDir,
        runtimePlan: { auth: {}, transport: { resolveExtraParams: () => ({}) } },
      });
      const session = fixture.input.prepared.sessionRuntime.agentSession.activeSession;
      bindStreamLlmRuntime(session.agent.streamFn!, defaultLlmRuntime);
      const transport: Parameters<typeof prepareEmbeddedAttemptTransport>[0] = {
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
      };
      await expect(
        prepareEmbeddedAttemptTransport({
          ...transport,
          attempt: {
            ...transport.attempt,
            config: providerConfig(model.provider, {
              api: "openai-responses",
              baseUrl: model.baseUrl,
              models: [configuredModel(model.id, model.name, { input: ["text"] })],
            }),
            media: [{ path: audioPath, contentType: "audio/wav", nativeAudio: true }],
            prompt: "describe the attachment",
          },
        }),
      ).rejects.toThrow(/accepts audio input/);
      expect(provider).toBeUndefined();
      const target = createSqliteTranscriptTarget({ dir: testState.workspaceDir });
      const media = [{ path: audioPath, contentType: "audio/wav", nativeAudio: true }] as const;
      const recorder = createUserTurnTranscriptRecorder({
        target,
        message: {
          role: "user",
          content: "listen",
          timestamp: 1,
          idempotencyKey: "bound-recording:user",
          __openclaw: { media, chatSendRuntime: { recordingRevision: "other-destination" } },
        },
      });
      await recorder.persistApproved();
      await expect(
        prepareEmbeddedAttemptTransport({
          ...transport,
          attempt: {
            ...transport.attempt,
            media: [...media],
            userTurnTranscriptRecorder: recorder,
            fallbackActive: true,
          },
        }),
      ).rejects.toThrow(/recording destination changed/i);
      expect(await readTranscriptMessages(target)).toMatchObject([
        { role: "user", excludeFromContext: true, __openclaw: { media } },
      ]);
      expect(provider).toBeUndefined();
      const replyOperation = createReplyOperation({
        sessionId: transport.attempt.sessionId,
        sessionKey: "agent:main:recording-retry",
        resetTriggered: false,
      });
      try {
        trackSteeredRecording(replyOperation, recorder);
        recorder.markSentToProvider?.();
        await recorder.waitForRuntimePersistence();
        const confirmed = await readTranscriptMessages(target);
        expect(confirmed[0]?.excludeFromContext).toBeUndefined();
        expect(readUnsentTurnRecordings(replyOperation)).toEqual([]);
        for (const input of [
          { userTurnTranscriptRecorder: recorder, media: [...media] },
          { userTurnTranscriptRecorder: recorder, skipPreparedUserTurnMessage: true },
          { replyOperation },
        ]) {
          await expect(
            prepareEmbeddedAttemptTransport({
              ...transport,
              attempt: {
                ...transport.attempt,
                ...input,
                fallbackActive: true,
                suppressNextUserMessagePersistence: true,
              },
            }),
          ).rejects.toThrow(/recording destination changed/i);
          expect(provider).toBeUndefined();
          expect(await readTranscriptMessages(target)).toEqual(confirmed);
        }
      } finally {
        replyOperation.complete();
      }
      await prepareEmbeddedAttemptTransport(transport);
      const videoPath = path.join(testState.workspaceDir, "previous.mp4");
      await fs.writeFile(
        videoPath,
        Buffer.from("0000001c6674797069736f6d0000000069736f6d0000000000000000", "hex"),
      );
      const message = {
        role: "user" as const,
        content: "describe the attachment",
        timestamp: 1,
        __openclaw: {
          media: [
            { path: videoPath, contentType: "video/mp4" },
            { path: imagePath, contentType: "image/png" },
            { path: audioPath, contentType: "audio/wav", nativeAudio: true },
          ],
        },
      };
      await (await session.agent.streamFn!(model, { messages: [message] }, {})).result();

      expect(providerOptions?.[PROVIDER_MODEL_INPUT]).toEqual(["text", "image", "audio"]);
      expect(provider?.messages[0]?.content).toContainEqual({
        type: "text",
        text: "(video omitted: provider does not support native video)",
      });
      expect(provider?.messages[0]?.content).toContainEqual({
        type: "audio",
        data: audio.toString("base64"),
        mimeType: "audio/wav",
      } satisfies AudioContent);
      expect(provider?.messages[0]?.content).toContainEqual({
        type: "image",
        data: image.toString("base64"),
        mimeType: "image/png",
      });

      const url = "media://inbound/clip.wav";
      const upload = {
        url,
        contentType: "audio/wav",
        nativeAudio: true,
        audioUpload: true,
      } as const;
      for (const current of [true, false]) {
        const textOnly = await createFixture({ exerciseTerminalMerges: false });
        const plainSession = textOnly.input.prepared.sessionRuntime.agentSession.activeSession;
        bindStreamLlmRuntime(plainSession.agent.streamFn!, defaultLlmRuntime);
        await prepareEmbeddedAttemptTransport({
          ...transport,
          session: plainSession,
          attempt: {
            ...transport.attempt,
            config: { tools: { media: { audio: { enabled: false } } } },
            media: current ? [upload] : undefined,
          },
        });
        const user = { ...message, content: "listen", __openclaw: { media: [upload] } };
        const messages = current
          ? [user]
          : [user, { role: "user" as const, content: "again", timestamp: 2 }];
        await (await plainSession.agent.streamFn!(model, { messages }, {})).result();
        const expected = [
          { type: "text", text: "listen" },
          { type: "text", text: expect.stringContaining(url) },
        ];
        expect(rawContent).toEqual(expected);
        expect(provider?.messages[0]?.content).toEqual(expected);
      }
    });
  });

  it("keeps the no-model notice when a text-only model has no extra provider modalities", async () => {
    await withOpenClawTestState({ label: "provider-video-notice" }, async (testState) => {
      const videoPath = path.join(testState.workspaceDir, "clip.mp4");
      await fs.writeFile(
        videoPath,
        Buffer.from("0000001c6674797069736f6d0000000069736f6d0000000000000000", "hex"),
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
        { ...testModel, input: ["text" as const, "image" as const] },
        runtimeHandle,
      );
      const fixture = await createFixture({ exerciseTerminalMerges: false });
      Object.assign(fixture.input.attempt, {
        config: providerConfig(model.provider, {
          api: "openai-responses",
          baseUrl: model.baseUrl,
          models: [configuredModel(model.id, model.name, { input: ["text", "image"] })],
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
      const notice = "[Video attachment not analyzed: no video-understanding model is configured]";
      fixture.input.attempt.mediaAttachmentMarkers = [
        { text: notice, consumesMarkerBudget: true, videoFactIndex: 0 },
      ];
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
        content: `watch this clip\n\n${notice}`,
        timestamp: 1,
        __openclaw: { media: [{ path: videoPath, contentType: "video/mp4" }] },
      };
      await (await session.agent.streamFn!(model, { messages: [message] }, {})).result();
      const content = provider?.messages[0]?.content;
      expect(content).toContainEqual({ type: "text", text: `watch this clip\n\n${notice}` });
      expect(content).toContainEqual({
        type: "text",
        text: "(video omitted: provider does not support native video)",
      });
      expect(content?.some((block) => block.type === "video")).toBe(false);
    });
  });
});
