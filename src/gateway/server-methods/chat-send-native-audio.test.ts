import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { materializeProviderContext } from "../../agents/embedded-agent-runner/run/images.js";
import { resolveAttemptProviderInput } from "../../agents/model-input.js";
import { buildInboundMediaNoteProjection } from "../../auto-reply/media-note.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeAttachments } from "../../media-understanding/attachments.normalize.js";
import { selectAttachments } from "../../media-understanding/attachments.select.js";
import { buildPersistedUserTurnMessage } from "../../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { persistInboundImagesForTranscript } from "../chat-attachments.js";
import { queuedChatInputAdmission } from "../queued-chat-input-admission.js";
import { expectRpcFailure } from "../rpc-frame.test-support.js";
import {
  attachmentConfig,
  attachmentParams,
  prepareAttachmentFixture,
} from "./chat-send-attachments.test-support.js";
import { normalizeChatSendRequest } from "./chat-send-request.js";
import { resolveSessionCreateInitialTurn } from "./session-create-initial-turn.js";

it.each(
  [
    undefined,
    "data:;base64,",
    "DATA:;rate=24000;BASE64,  ",
    "data:audio/wav;base64,  ",
    "data:audio/wav;codecs=pcm;base64,",
    "DATA:audio/wav;rate=16000;channels=1;BASE64, ",
  ].flatMap((content) => [false, true].map((sibling) => ({ content, sibling }))),
)(
  "refuses an empty recording instead of sending the rest (sibling: $sibling, content: $content)",
  async ({ sibling, content }) => {
    const params = attachmentParams("missing-recording", "note.txt", "kept", { message: "Listen" });
    const attachments = [
      ...(sibling ? params.attachments : []),
      {
        type: "native-audio",
        mimeType: "audio/wav",
        ...(content === undefined ? {} : { content }),
      },
    ];
    expect(
      resolveSessionCreateInitialTurn({
        message: sibling ? params.message : undefined,
        attachments,
      }),
    ).toBeNull();
    const result = await normalizeChatSendRequest({
      client: null,
      params: { ...params, attachments },
    });
    expectRpcFailure(result, expect.stringMatching(/remove.*record.*again/i));
  },
);

function enabledConfig(...args: Parameters<typeof attachmentConfig>) {
  const cfg = attachmentConfig(...args);
  return {
    ...cfg,
    gateway: { ...cfg.gateway, controlUi: { experimental: { audioRecordings: true } } },
  };
}

const wav = Buffer.from(
  "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
  "hex",
);

it.each(["audio/wav", "", ";rate=24000"])(
  "accepts a nonempty recording data URL in an initial turn (%s)",
  (type) => {
    const content = `data:${type};base64,${wav.toString("base64")}`;
    expect(
      resolveSessionCreateInitialTurn({
        attachments: [{ type: "native-audio", mimeType: "audio/wav", content }],
      }),
    ).toMatchObject({ hasInitialTurn: true, attachments: [{ content }] });
  },
);

it("rejects a tagged clip from an older tab even after Retry renews its ID", async () => {
  const params = attachmentParams("fresh-retry", "clip.wav", wav);
  const result = await normalizeChatSendRequest({
    client: null,
    params: {
      ...params,
      attachments: [
        {
          type: "native-audio",
          mimeType: "audio/wav",
          content: wav.toString("base64"),
          recordingRevision: "rc1." + "a".repeat(43) + "." + "b".repeat(43),
        },
      ],
    },
  });
  expectRpcFailure(result, expect.stringMatching(/refresh.*recording/i));
});

it("rejects a new recording before offload when Labs is off", async () => {
  await withOpenClawTestState({ label: "recording-disabled" }, async (state) => {
    const params = attachmentParams("disabled-recording", "clip.wav", wav);
    assert(params.attachments[0]);
    Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
    const loadGatewayModelCatalog = vi.fn(async () => []);
    const { result, respond } = await prepareAttachmentFixture({
      params,
      session: { cfg: attachmentConfig(state) },
      abortCleanup: () => {},
      context: { logGateway: createSubsystemLogger("test/native-audio"), loadGatewayModelCatalog },
    });
    expect(result.ok).toBe(false);
    expect(loadGatewayModelCatalog).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("Settings → Labs") }),
    );
  });
});

function recordingCatalog(audio = true) {
  return {
    models: [
      {
        id: "fixture",
        provider: "fixture",
        name: "fixture",
        input: audio ? ["text" as const, "audio" as const] : ["text" as const],
      },
    ],
  };
}

it.each([
  { enabled: false, recorded: true },
  { enabled: true, recorded: true },
  { enabled: true, recorded: true, revision: "previous-destination" },
  { enabled: false, recorded: false },
  { enabled: false, recorded: false, uploaded: true },
  { enabled: false, recorded: false, uploaded: true, agentSession: true },
])(
  "checks restored input before dispatch (enabled: $enabled, recorded: $recorded, uploaded: $uploaded, agent session: $agentSession, revision: $revision)",
  async ({ enabled, recorded, uploaded, agentSession, revision }) => {
    await withOpenClawTestState({ label: "restore-recording" }, async (state) => {
      const params = { ...attachmentParams("recovered-audio", "clip.wav", wav), attachments: [] };
      const message = buildPersistedUserTurnMessage({
        text: params.message,
        media: [
          {
            url: "media://inbound/clip.wav",
            contentType: "audio/wav",
            ...(recorded || uploaded ? { nativeAudio: true as const } : {}),
            ...(uploaded ? { audioUpload: true as const } : {}),
          },
        ],
      });
      if (revision) {
        message["__openclaw"] = {
          ...message["__openclaw"],
          chatSendRuntime: { recordingRevision: revision },
        };
      }
      const { result, respond } = await queuedChatInputAdmission.run(
        {
          requestFingerprint: "restore",
          target: {
            agentId: "main",
            sessionId: "restored",
            sessionKey: params.sessionKey,
            storePath: state.stateDir,
            inputId: "input",
            runId: params.idempotencyKey,
            requestHash: "restore",
            message,
          },
        },
        () =>
          prepareAttachmentFixture({
            params,
            session: {
              cfg: enabled ? enabledConfig(state) : attachmentConfig(state),
              entry: agentSession ? { sessionId: "restored" } : undefined,
            },
            context: {
              logGateway: createSubsystemLogger("test/native-audio"),
              getRuntimeConfig: () => enabledConfig(state),
              readPreparedModelsList: async () => recordingCatalog(!uploaded),
            },
            abortCleanup: () => {},
          }),
      );
      if (revision) {
        expect(result.ok).toBe(false);
        expect(respond).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ message: expect.stringContaining("destination changed") }),
        );
        return;
      }
      if (recorded && !enabled) {
        expect(result.ok).toBe(false);
        expect(respond).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ message: expect.stringContaining("Settings → Labs") }),
        );
        return;
      }
      assert(result.ok);
      expect(result.value.mediaPathOffloads).toMatchObject([{ url: "media://inbound/clip.wav" }]);
      if (agentSession) {
        const media = result.value.mediaPathOffloads;
        expect(normalizeAttachments(media)).toHaveLength(0);
        expect(buildInboundMediaNoteProjection({ media })).toMatchObject({
          text: undefined,
          media: [{ nativeAudio: true, audioUpload: true }],
        });
      } else if (uploaded) {
        expect(normalizeAttachments(result.value.mediaPathOffloads)).toHaveLength(1);
      }
    });
  },
);

it.each([
  { type: "native-audio" },
  { type: "native-audio", prefix: "data:audio/wav;codecs=pcm;base64," },
  { type: "audio" },
  { type: "file" },
])(
  "routes a $type WAV ($prefix) to native input or ordinary file understanding, never both",
  async ({ type, prefix }) => {
    await withOpenClawTestState({ label: "native-chat-audio" }, async (state) => {
      const params = attachmentParams("native-audio", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { mimeType: "audio/wav", type });
      if (prefix) {
        params.attachments[0].content = prefix + params.attachments[0].content;
      }
      const logGateway = createSubsystemLogger("test/native-audio");
      const loadGatewayModelCatalog = vi.fn(async () => [
        {
          provider: "fixture",
          id: "fixture",
          name: "Audio",
          api: "openai-responses" as const,
          input: ["text" as const, "audio" as const],
        },
      ]);
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg: enabledConfig(state, { mode: "off" }) },
        context: {
          logGateway,
          loadGatewayModelCatalog,
          getRuntimeConfig: () => enabledConfig(state),
          readPreparedModelsList: async () => ({
            models: await loadGatewayModelCatalog(),
          }),
        },
      });
      if (!result.ok) {
        throw new Error("Expected audio admission");
      }
      const { mediaPathOffloads, offloadedRefs, parsedImages } = result.value;
      const selected = selectAttachments({
        capability: "audio",
        attachments: normalizeAttachments(mediaPathOffloads),
      }).selected;
      if (type !== "native-audio") {
        expect(selected).toHaveLength(1);
        expect(loadGatewayModelCatalog).not.toHaveBeenCalled();
        expect(offloadedRefs[0]?.nativeAudio).toBeUndefined();
        return;
      }
      expect(selected).toHaveLength(0);
      expect(result.value.parsedMessage).toBe("");
      const projection = buildInboundMediaNoteProjection({ media: mediaPathOffloads });
      expect(projection.text).toBeUndefined();
      expect(projection.media[0]?.nativeAudio).toBe(true);
      const mixed = buildInboundMediaNoteProjection({
        media: [...mediaPathOffloads, { kind: "document", path: "other.pdf" }],
      });
      expect(mixed.text).toContain("other.pdf");
      expect(mixed.text).not.toContain("clip.wav");
      expect(mixed.mediaIndexes).toEqual([0, 1]);
      const { entries } = await persistInboundImagesForTranscript({
        images: parsedImages,
        offloadedRefs,
        log: logGateway,
        logContext: "audio fixture",
      });
      assert(entries[0]);
      entries[0].fact.audioCaption = "DISPLAY ONLY";
      const saved = buildPersistedUserTurnMessage({
        text: "",
        media: entries.map(({ fact }) => fact),
      });
      expect(JSON.stringify(saved)).not.toContain(wav.toString("base64"));
      expect(JSON.stringify(saved)).toContain("DISPLAY ONLY");
      const context = { messages: [saved], systemPrompt: "system", tools: [] };
      const input = { context, workspaceDir: state.workspaceDir, supportsNativeAudio: true };
      const provider = await materializeProviderContext(input);
      expect(provider.messages[0]?.content).toEqual([
        { type: "audio", data: wav.toString("base64"), mimeType: "audio/wav" },
      ]);
      expect(JSON.stringify(provider)).not.toContain("DISPLAY ONLY");
      await expect(
        materializeProviderContext({ ...input, supportsNativeAudio: false }),
      ).rejects.toThrow(/audio input/i);
      const later = await materializeProviderContext({
        ...input,
        context: {
          ...context,
          messages: [saved, { role: "user", content: "again", timestamp: 2 }],
        },
      });
      expect(later.messages[0]).toEqual(provider.messages[0]);
      expect(later.messages[1]?.content).toBe("again");
    });
  },
);

it.each([
  { message: "", reason: "accepts audio input" },
  { message: "/btw What is making this sound?", reason: "main chat" },
])(
  "rejects a recording before dispatch rather than substituting text: $message",
  async ({ message, reason }) => {
    await withOpenClawTestState({ label: "unsupported-chat-audio" }, async (state) => {
      const params = attachmentParams("unsupported-audio", "clip.wav", wav, { message });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const { result, respond } = await prepareAttachmentFixture({
        params,
        session: { cfg: enabledConfig(state) },
        abortCleanup: () => {},
        context: {
          logGateway: createSubsystemLogger("test/native-audio"),
          getRuntimeConfig: () => enabledConfig(state),
          readPreparedModelsList: async () => recordingCatalog(Boolean(message)),
        },
      });
      expect(result.ok).toBe(false);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ message: expect.stringContaining(reason) }),
      );
    });
  },
);

it.each([true, false])(
  "routes a deliberate WAV upload by capability even with the mic off (audio: %s)",
  async (supported) => {
    await withOpenClawTestState({ label: "uploaded-wav" }, async (state) => {
      const params = attachmentParams("file-audio", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { mimeType: "audio/wav", type: "file", origin: "file" });
      const cfg = attachmentConfig(state, { mode: "off" });
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg },
        context: {
          logGateway: createSubsystemLogger("test/upload"),
          getRuntimeConfig: () => cfg,
          readPreparedModelsList: async () => recordingCatalog(supported),
        },
      });
      assert(result.ok);
      const { mediaPathOffloads } = result.value;
      expect(mediaPathOffloads[0]?.nativeAudio === true).toBe(supported);
      expect(
        selectAttachments({
          capability: "audio",
          attachments: normalizeAttachments(mediaPathOffloads),
        }).selected,
      ).toHaveLength(supported ? 0 : 1);
      if (supported) {
        const [upload] = mediaPathOffloads;
        assert(upload?.audioUpload && upload.url);
        const message = buildPersistedUserTurnMessage({
          text: "",
          media: [{ ...upload, audioCaption: "DISPLAY ONLY" }],
        });
        const input = { workspaceDir: state.workspaceDir, context: { messages: [message] } };
        const request = await materializeProviderContext({ ...input, supportsNativeAudio: true });
        expect(request.messages[0]?.content).toEqual([
          { type: "audio", data: wav.toString("base64"), mimeType: "audio/wav" },
        ]);
        const downgraded = await materializeProviderContext({
          ...input,
          supportsNativeAudio: false,
        });
        expect(downgraded.messages[0]?.content).toEqual([
          { type: "text", text: expect.stringContaining(upload.url) },
        ]);
        expect(JSON.stringify(downgraded)).not.toContain("DISPLAY ONLY");
        expect(JSON.stringify(downgraded)).not.toContain(state.stateDir);
      }
    });
  },
);

it("rejects a retained recording after the chosen route changes without offloading it", async () => {
  await withOpenClawTestState({ label: "changed-route" }, async (state) => {
    const cfg = enabledConfig(state, { mode: "off" });
    const params = attachmentParams("stale-audio", "clip.wav", wav, { message: "" });
    assert(params.attachments[0]);
    Object.assign(params.attachments[0], {
      type: "native-audio",
      recordingRevision: "earlier",
      mimeType: "audio/wav",
    });
    const abortCleanup = vi.fn();
    const { result, respond } = await prepareAttachmentFixture({
      params,
      abortCleanup,
      session: { cfg },
      context: {
        logGateway: createSubsystemLogger("test/changed"),
        getRuntimeConfig: () => cfg,
        readPreparedModelsList: async () => recordingCatalog(),
      },
    });
    expect(result.ok).toBe(false);
    expect(abortCleanup).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("destination changed") }),
    );
  });
});

it.each(
  (
    [
      "openai-responses",
      "google-generative-ai",
      "openai-completions",
      "google-interactions",
    ] as const
  ).flatMap((api) => [true, false].map((supported) => ({ api, supported }))),
)(
  "uses the discovered $api endpoint when refreshed audio support is $supported",
  async ({ api, supported }) => {
    await withOpenClawTestState({ label: "refresh-recording" }, async (state) => {
      const params = attachmentParams("discovery", "clip.wav", wav);
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const cfg = enabledConfig(state, { mode: "off" });
      const route = { api, baseUrl: "https://fixture.invalid/v1" };
      const row = {
        ...route,
        provider: "fixture",
        id: "fixture",
        name: "fixture",
        input: supported ? ["text" as const] : ["text" as const, "audio" as const],
      };
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg },
        abortCleanup: () => {},
        context: {
          logGateway: createSubsystemLogger("test/native-audio"),
          getRuntimeConfig: () => enabledConfig(state),
          readPreparedModelsList: async () => ({ models: [row] }),
          loadGatewayModelCatalogSnapshot: async () => ({
            agentId: "main",
            agentDir: state.agentDir(),
            catalogComplete: true,
            workspaceDir: state.workspaceDir,
            config: cfg,
            entries: [row],
            routeVariants: [],
            acceptedDiscoveryOrigins: [{ provider: "fixture" }],
          }),
        },
      });
      assert(result.ok);
      expect(result.value.mediaPathOffloads[0]?.nativeAudio).toBe(true);
      const resolved = {
        ...row,
        input: ["text" as const],
        [Symbol.for("openclaw.internal.endpoint-input.v1")]: {
          ...route,
          modalities: supported ? ["text", "audio"] : ["text"],
        },
      };
      const input = resolveAttemptProviderInput(resolved, cfg);
      const request = materializeProviderContext({
        workspaceDir: state.workspaceDir,
        supportsNativeAudio: input?.includes("audio"),
        context: {
          messages: [
            buildPersistedUserTurnMessage({
              text: "listen",
              media: result.value.mediaPathOffloads,
            }),
          ],
        },
      });
      if (supported) {
        expect((await request).messages[0]?.content).toContainEqual({
          type: "audio",
          data: wav.toString("base64"),
          mimeType: "audio/wav",
        });
      } else {
        await expect(request).rejects.toThrow(/accepts audio input/);
      }
    });
  },
);

it("rejects a recording identified only by its filename and MIME hint", async () => {
  await withOpenClawTestState({ label: "invalid-recording" }, async (state) => {
    const params = attachmentParams("invalid-recording", "clip.wav", Buffer.from("a"));
    assert(params.attachments[0]);
    Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
    const { result, respond } = await prepareAttachmentFixture({
      params,
      session: { cfg: enabledConfig(state) },
      abortCleanup: () => {},
      context: {
        logGateway: createSubsystemLogger("test/native-audio"),
        getRuntimeConfig: () => enabledConfig(state),
        readPreparedModelsList: async () => recordingCatalog(),
        loadGatewayModelCatalog: async () => [
          {
            id: "fixture",
            provider: "fixture",
            name: "fixture",
            api: "openai-responses",
            input: ["text", "audio"],
          },
        ],
      },
    });
    expect(result.ok).toBe(false);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringMatching(/WAV or MP3/) }),
    );
  });
});

it.each([[17], [9, 8]])(
  "rejects 17 MiB of recordings at admission (%s MiB first)",
  async (first, second = 0) => {
    await withOpenClawTestState({ label: "oversized-native-audio" }, async (state) => {
      const clip = Buffer.alloc(first * 1024 * 1024);
      wav.copy(clip);
      clip.writeUInt32LE(clip.length - 8, 4);
      clip.writeUInt32LE(clip.length - 44, 40);
      const params = attachmentParams("large-audio", "clip.wav", clip, { message: "" });
      if (second) {
        const next = clip.subarray(0, second * 1024 * 1024);
        next.writeUInt32LE(next.length - 8, 4);
        next.writeUInt32LE(next.length - 44, 40);
        const other = attachmentParams("large-audio", "second.wav", next);
        assert(other.attachments[0]);
        params.attachments.push(
          Object.assign(other.attachments[0], { type: "native-audio", mimeType: "audio/wav" }),
        );
      }
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const { result, respond } = await prepareAttachmentFixture({
        params,
        session: { cfg: enabledConfig(state, { mode: "off" }) },
        abortCleanup: () => {},
        context: {
          logGateway: createSubsystemLogger("test/native-audio"),
          getRuntimeConfig: () => enabledConfig(state),
          readPreparedModelsList: async () => recordingCatalog(),
          loadGatewayModelCatalog: async () => [
            {
              id: "fixture",
              provider: "fixture",
              name: "Audio",
              api: "openai-responses",
              input: ["text", "audio"],
            },
          ],
        },
      });
      expect(result.ok).toBe(false);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          message: expect.stringMatching(/exceeds.*limit.*shorter clip or fewer recordings/i),
        }),
      );
    });
  },
);
