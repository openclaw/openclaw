import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { maybeHandleResetCommand } from "../../auto-reply/reply/commands-reset.js";
import { buildCommandTestParams } from "../../auto-reply/reply/commands.test-harness.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as attachmentRunner from "../../media-understanding/runner.attachment.js";
import {
  createSqliteTranscriptTarget,
  persistUserTurnTranscript,
  readTranscriptMessages,
} from "../../sessions/user-turn-transcript.test-support.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import * as chatAttachments from "../chat-attachments.js";
import { sanitizeChatHistoryMessage } from "../chat-display-projection.sanitize.js";
import * as talkConfig from "../talk/session-config.js";
import { prepareVoice, requireInputText } from "./chat-send-user-turn-family.test-support.js";
import {
  createClientInfo,
  createUserTurnInputController,
} from "./chat-send-user-turn.test-support.js";

const { transcribeAudioAttachments } = vi.hoisted(() => ({ transcribeAudioAttachments: vi.fn() }));
vi.mock("../../media-understanding/audio-preflight.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../media-understanding/audio-preflight.js")>()),
  transcribeAudioAttachments,
}));

function voiceRef(id = "voice.ogg") {
  return {
    mediaRef: `media://inbound/${id}`,
    id,
    path: `/state/media/inbound/${id}`,
    kind: "audio" as const,
    mimeType: "audio/ogg",
    label: id,
    sizeBytes: 12,
    sourceIndex: 0,
  };
}
function mockTranscript(text: string) {
  transcribeAudioAttachments.mockImplementationOnce(async ({ ctx }) => {
    if (ctx.media?.[0]) {
      ctx.media[0] = { ...ctx.media[0], transcribed: true };
    }
    ctx.MediaUnderstandingTranscriptText = `Transcript:\n${text}`;
    return text;
  });
}
function mockPersistence(
  omission: Awaited<
    ReturnType<typeof chatAttachments.persistInboundImagesForTranscript>
  >["omission"] = "none",
) {
  return vi
    .spyOn(chatAttachments, "persistInboundImagesForTranscript")
    .mockResolvedValueOnce({ entries: [], omission });
}

describe("prepareChatSendUserTurn audio", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    transcribeAudioAttachments.mockReset();
  });
  const tempDirs = useSessionStoreTempDirs(
    (cleanup) =>
      afterAll(async () => {
        await cleanup();
        clearRuntimeConfigSnapshot();
      }),
    "chat-audio-history-",
  );
  function prepareNativeVoice({
    preferredModel = "fixture/stt",
    enabled = true,
    echoTranscript = true,
    text = "typed",
    assertInputCurrent,
  }: {
    preferredModel?: string;
    enabled?: boolean;
    echoTranscript?: boolean;
    text?: string;
    assertInputCurrent?: () => void;
  } = {}) {
    const refs = [
      { ...voiceRef("first.wav"), mimeType: "audio/wav", nativeAudio: true as const },
      {
        ...voiceRef("second.mp3"),
        sourceIndex: 1,
        mimeType: "audio/mpeg",
        nativeAudio: true as const,
      },
    ];
    return prepareVoice({
      text,
      assertInputCurrent,
      cfg: {
        plugins: { enabled: false },
        tools: {
          media: {
            models: [{ provider: "fixture", model: "stt", capabilities: ["audio"] }],
            audio: {
              enabled,
              echoTranscript,
              preferredModel: preferredModel || undefined,
              attachments: { prefer: "last" },
            },
          },
        },
      },
      attachments: {
        offloadedRefs: refs,
        mediaPathOffloads: refs.map(({ path, mediaRef, mimeType, nativeAudio }) => ({
          path,
          url: mediaRef,
          contentType: mimeType,
          nativeAudio,
        })),
      },
    });
  }

  it.each([true, false])(
    "persists only the selected clip's display caption with echo %s",
    async (echoTranscript) => {
      const canary = "/reset caption-only-canary";
      const transcribe = vi
        .spyOn(attachmentRunner, "runAttachmentEntries")
        .mockImplementation(async ({ attachment }) => ({
          attempts: [],
          processing: "completed",
          output: {
            kind: "audio.transcription",
            attachmentIndex: attachment.index,
            text: canary,
            provider: "fixture",
          },
        }));
      setRuntimeConfigSnapshot({});
      const prepared = prepareNativeVoice({ echoTranscript, text: echoTranscript ? "typed" : "" });
      const input = await prepared.readInput();
      expect(transcribe).toHaveBeenCalledOnce();
      expect(transcribe.mock.calls[0]?.[0]).toMatchObject({
        cfg: { tools: { media: { audio: { echoTranscript: false } } } },
        attachment: {
          index: 1,
          path: "/state/media/inbound/second.mp3",
          url: "media://inbound/second.mp3",
          mime: "audio/mpeg",
          alreadyTranscribed: false,
        },
      });
      expect(input.media?.map((fact) => fact.audioCaption)).toEqual([undefined, canary]);
      expect(prepared.replyOptionMedia).toEqual([
        {
          path: "/state/media/inbound/first.wav",
          url: "media://inbound/first.wav",
          contentType: "audio/wav",
          nativeAudio: true,
        },
        {
          path: "/state/media/inbound/second.mp3",
          url: "media://inbound/second.mp3",
          contentType: "audio/mpeg",
          nativeAudio: true,
        },
      ]);
      expect(input.text).toBe(prepared.baseInput.text);
      prepared.applyApprovedText(requireInputText(input));
      expect(prepared.ctx.Transcript).toBeUndefined();
      expect(prepared.ctx.media?.some((fact) => fact.transcribed)).toBe(false);
      expect(
        JSON.stringify([
          prepared.ctx,
          prepared.replyOptionMedia,
          await prepared.pluginBoundMediaPromise,
        ]),
      ).not.toContain(canary);
      const target = createSqliteTranscriptTarget({ dir: tempDirs.make() });
      await persistUserTurnTranscript({ ...target, input, updateMode: "none" });
      const [reloaded] = await readTranscriptMessages(target);
      expect(sanitizeChatHistoryMessage(reloaded).message).toMatchObject({
        role: "user",
        __openclaw: {
          media: [
            { url: "media://inbound/first.wav" },
            { url: "media://inbound/second.mp3", audioCaption: canary },
          ],
        },
      });
      expect(JSON.stringify(reloaded?.content)).not.toContain(canary);
    },
  );

  it("uses a ready local Talk transcriber for automatic captions without changing the prompt", async () => {
    vi.spyOn(talkConfig, "resolveLocalRecordingCaptionModel").mockResolvedValue({
      provider: "fixture",
      model: "stt",
    });
    const run = vi
      .spyOn(attachmentRunner, "runAttachmentEntries")
      .mockImplementation(async ({ attachment }) => ({
        attempts: [],
        processing: "completed",
        output: {
          kind: "audio.transcription",
          attachmentIndex: attachment.index,
          text: "Local caption",
          provider: "fixture",
        },
      }));
    const prepared = prepareNativeVoice({ preferredModel: "", text: "" });
    const input = await prepared.readInput();
    expect(run).toHaveBeenCalledOnce();
    expect(input.media?.map((fact) => fact.audioCaption)).toEqual([undefined, "Local caption"]);
    expect(input.text).toBe("");
    expect(JSON.stringify(prepared.ctx)).not.toContain("Local caption");
  });

  it.each([{ preferredModel: "" }, { preferredModel: "unknown/stt" }, { enabled: false }])(
    "skips recording captions without a usable selection: %j",
    async (options) => {
      const transcribe = vi.spyOn(attachmentRunner, "runAttachmentEntries");
      const prepared = prepareNativeVoice(options);
      expect((await prepared.readInput()).text).toBe("typed");
      expect(transcribe).not.toHaveBeenCalled();
      expect(transcribeAudioAttachments).not.toHaveBeenCalled();
    },
  );

  it("keeps native clips and offloaded images once in steer order, excluding dropped audio", async () => {
    const clip = { ...voiceRef("clip.wav"), mimeType: "audio/wav", nativeAudio: true as const };
    const image = {
      ...voiceRef("image.png"),
      kind: "image" as const,
      mimeType: "image/png",
      sourceIndex: 2,
    };
    const prepared = prepareVoice({
      cfg: {},
      attachments: {
        imageOrder: ["offloaded"],
        offloadedRefs: [clip, { ...voiceRef(), sourceIndex: 1 }, image],
        mediaPathOffloads: [
          { path: clip.path, contentType: clip.mimeType, nativeAudio: true },
          { path: voiceRef().path, contentType: "audio/ogg" },
        ],
      },
    });
    expect(prepared.replyOptionMedia).toEqual([
      { path: clip.path, url: clip.mediaRef, contentType: clip.mimeType, nativeAudio: true },
      { path: image.path, url: image.mediaRef, contentType: image.mimeType },
    ]);
    expect(prepared.replyOptionImages).toBeUndefined();
    expect((await prepared.readInput()).mediaImageLayout?.slots).toEqual([
      { kind: "offloaded", factIndex: 2 },
    ]);
    expect(transcribeAudioAttachments).not.toHaveBeenCalled();
  });

  it("strips stored captions when a queued clip re-enters the agent context", async () => {
    const transcribe = vi.spyOn(attachmentRunner, "runAttachmentEntries");
    const prepared = prepareVoice({
      cfg: {
        tools: {
          media: {
            models: [{ provider: "fixture", model: "stt", capabilities: ["audio"] }],
            audio: { echoTranscript: true, preferredModel: "fixture/stt" },
          },
        },
      },
      attachments: {
        mediaPathOffloads: [
          {
            url: "media://inbound/clip.wav",
            contentType: "audio/wav",
            nativeAudio: true,
            audioCaption: "stored caption",
          },
        ],
      },
    });
    await prepared.readInput();
    expect(transcribeAudioAttachments).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(prepared.ctx.media).toEqual([
      { url: "media://inbound/clip.wav", contentType: "audio/wav", nativeAudio: true },
    ]);
    expect(prepared.replyOptionMedia).toEqual(prepared.ctx.media);
    expect(JSON.stringify(prepared.ctx)).not.toContain("stored caption");
  });

  it("continues without a native caption on transcription failure but stops on revoked admission", async () => {
    const transcribe = vi
      .spyOn(attachmentRunner, "runAttachmentEntries")
      .mockRejectedValueOnce(new Error("offline"));
    const prepared = prepareNativeVoice();
    const input = await prepared.readInput();
    expect(input.text).toBe("typed");
    expect(input.media?.some((fact) => fact.audioCaption)).toBe(false);
    expect(transcribe).toHaveBeenCalledOnce();
    const revoked = prepareNativeVoice({
      assertInputCurrent: () => {
        throw new Error("admission expired");
      },
    });
    await expect(revoked.readInput()).rejects.toThrow("admission expired");
    expect(transcribe).toHaveBeenCalledOnce();
  });

  it.each([
    ["WebChat", GATEWAY_CLIENT_IDS.WEBCHAT_UI, GATEWAY_CLIENT_MODES.WEBCHAT],
    ["Control UI", GATEWAY_CLIENT_IDS.CONTROL_UI, GATEWAY_CLIENT_MODES.UI],
    ["macOS app", GATEWAY_CLIENT_IDS.MACOS_APP, GATEWAY_CLIENT_MODES.UI],
    ["iOS app", GATEWAY_CLIENT_IDS.IOS_APP, GATEWAY_CLIENT_MODES.UI],
    ["Android app", GATEWAY_CLIENT_IDS.ANDROID_APP, GATEWAY_CLIENT_MODES.UI],
  ] as const)(
    "persists a configured %s voice transcript in its canonical user turn",
    async (_name, id, mode) => {
      const clientInfo = createClientInfo({ id, mode });
      mockPersistence();
      mockTranscript("transcribed voice");
      setRuntimeConfigSnapshot({});
      const scope = {
        default: "allow" as const,
        rules: [{ match: { channel: "webchat" }, action: "allow" as const }],
      };
      const prepared = prepareVoice({
        text: "raw message",
        clientInfo,
        cfg: {
          tools: {
            media: {
              audio: {
                echoTranscript: true,
                echoFormat: "Heard: {transcript}",
                scope,
              },
            },
          },
        },
        attachments: {
          mediaPathOffloads: [
            {
              path: "/state/media/inbound/voice.ogg",
              contentType: "audio/ogg",
              fileName: "voice.ogg",
            },
          ],
          offloadedRefs: [voiceRef()],
        },
      });
      const input = await prepared.readInput();
      expect(input.text).toBe("raw message\nHeard: transcribed voice");
      const target = createSqliteTranscriptTarget({ dir: tempDirs.make() });
      await persistUserTurnTranscript({ ...target, input, updateMode: "none" });
      const [reloaded] = await readTranscriptMessages(target);
      expect(reloaded?.content).toBe("raw message\nHeard: transcribed voice");
      prepared.applyApprovedText(requireInputText(input));
      expect(prepared.ctx.Body).toBe("raw message\nHeard: transcribed voice");
      expect(prepared.ctx.MediaUnderstandingTranscriptText).toBe(
        "raw message\nHeard: transcribed voice",
      );
      expect(prepared.ctx.BodyForAgent).toContain(
        '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "transcribed voice"',
      );
      expect(prepared.ctx.BodyForAgent).not.toContain("Heard: transcribed voice");

      expect(transcribeAudioAttachments).toHaveBeenCalledOnce();
      expect(
        transcribeAudioAttachments.mock.calls[0]?.[0].cfg.tools.media.audio.echoTranscript,
      ).toBe(false);
      expect(prepared.ctx.media?.[0]?.transcribed).toBe(true);
      expect(prepared.ctx.Transcript).toBe("transcribed voice");
      expect(prepared.ctx.agentText).toContain(
        '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "transcribed voice"',
      );
    },
  );

  it("resolves transcript credentials and workspace from the selected agent", async () => {
    mockPersistence();
    let selectedPaths: { agentDir?: string; workspaceDir?: string } | undefined;
    transcribeAudioAttachments.mockImplementationOnce(async ({ ctx, agentDir, workspaceDir }) => {
      selectedPaths = { agentDir, workspaceDir };
      if (ctx.media?.[0]) {
        ctx.media[0] = { ...ctx.media[0], transcribed: true };
      }
      return "support transcript";
    });
    const prepared = prepareVoice({
      agentId: "support",
      sessionKey: "agent:support:main",
      cfg: {
        agents: {
          entries: {
            main: {
              agentDir: "/state/agents/main",
              workspace: "/work/main",
            },
            support: {
              agentDir: "/state/agents/support",
              workspace: "/work/support",
            },
          },
        },
        tools: {
          media: {
            audio: {
              echoTranscript: true,
              echoFormat: "Heard: {transcript}",
              scope: { default: "allow" },
            },
          },
        },
      },
      attachments: {
        mediaPathOffloads: [
          {
            path: "/state/media/inbound/support-voice.ogg",
            contentType: "audio/ogg",
            fileName: "support-voice.ogg",
          },
        ],
        offloadedRefs: [voiceRef("support-voice.ogg")],
      },
    });

    const input = await prepared.readInput();
    expect(input.text).toBe("caption\nHeard: support transcript");
    expect(prepared.ctx.AgentId).toBe("support");
    expect(selectedPaths).toEqual({
      agentDir: "/state/agents/support",
      workspaceDir: "/work/support",
    });
  });

  it("does not reintroduce a transcript removed by the approval hook", async () => {
    mockPersistence();
    mockTranscript("private transcript");
    const prepared = prepareVoice();

    await expect(prepared.readInput()).resolves.toMatchObject({
      text: "caption\nHeard: private transcript",
    });
    prepared.applyApprovedText("caption");
    expect(prepared.ctx.BodyForAgent).toBe("caption");
    expect(prepared.ctx.MediaUnderstandingTranscriptText).toBeUndefined();
    expect(prepared.ctx.BodyForAgent).not.toContain("private transcript");
    expect(prepared.ctx.Transcript).toBeUndefined();

    prepared.applyApprovedText("caption\nHeard: [redacted]");
    expect(prepared.ctx.BodyForAgent).toBe("caption\nHeard: [redacted]");
    expect(prepared.ctx.BodyForAgent).not.toContain("private transcript");
    expect(prepared.ctx.Transcript).toBeUndefined();
  });

  it.each(["none", "inline-image-save-failed"] as const)(
    "preserves approved caption and transcribed speech with media omission %s",
    async (omission) => {
      mockPersistence(omission);
      mockTranscript("approved transcript");
      const prepared = prepareVoice({
        text: "a longer caption",
        attachments: {
          imageOrder: ["inline"],
          parsedImages: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
        },
      });

      const input = await prepared.readInput();
      expect(prepared.replyOptionImages).toEqual([
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ]);
      expect(input.text).toContain("a longer caption\nHeard: approved transcript");
      const omissionSuffix =
        omission === "inline-image-save-failed"
          ? "\n[image attachment omitted: durable managed media claim unavailable]"
          : "";
      expect(input.text).toBe("a longer caption\nHeard: approved transcript" + omissionSuffix);
      prepared.applyApprovedText("x\nHeard: approved transcript" + omissionSuffix);
      expect(prepared.ctx.BodyForAgent).toBe(
        'x\n[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "approved transcript"' +
          omissionSuffix,
      );
      expect(prepared.ctx.BodyForAgent).not.toContain("Heard:");
      expect(prepared.ctx.CommandBody).toBe("x");
      expect(prepared.ctx.BodyForCommands).toBe("x");
      expect(prepared.ctx.RawBody).toBe("x");
      expect(prepared.ctx.CommandTurn?.body).toBe("x");
    },
  );

  it.each(["", null, undefined])(
    "keeps transcript echo out of command parsing after approval with base text %s",
    async (baseText) => {
      mockPersistence();
      mockTranscript("/reset");
      const inputController = createUserTurnInputController("");
      inputController.controller.baseInput.text = baseText;
      const prepared = prepareVoice({
        input: inputController,
        text: "",
        attachments: { offloadedRefs: [voiceRef()] },
      });
      const input = await prepared.readInput();
      expect(input.text).toBe("Heard: /reset");
      prepared.applyApprovedText(requireInputText(input));
      expect(prepared.ctx.Body).toBe("Heard: /reset");
      expect(prepared.ctx.BodyForAgent).toBe(
        '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "/reset"',
      );
      expect(prepared.ctx.CommandTurn).toMatchObject({ kind: "normal", body: "" });
      expect(prepared.ctx.CommandBody).toBe("");
      expect(prepared.ctx.BodyForCommands).toBe("");
      expect(prepared.ctx.RawBody).toBe("");
      expect(prepared.ctx.CommandSource).toBeUndefined();
      expect(prepared.isInternalTextSlashCommandTurn).toBe(false);
      expect(prepared.ctx.media?.[0]?.transcribed).toBe(true);
    },
  );

  it("does not dispatch a raw slash command from a transcript-only echo", async () => {
    mockPersistence();
    mockTranscript("/reset");
    const sessionEntry = { sessionId: "voice-session", updatedAt: 1 };
    const prepared = prepareVoice({
      text: "",
      cfg: {
        commands: { text: true },
        tools: { media: { audio: { echoTranscript: true, echoFormat: "{transcript}" } } },
      },
      attachments: { offloadedRefs: [voiceRef()] },
    });

    const input = await prepared.readInput();
    expect(input.text).toBe("/reset");
    prepared.applyApprovedText(requireInputText(input));
    expect(prepared.ctx.Body).toBe("/reset");
    expect(prepared.ctx.BodyForAgent).toContain(
      '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "/reset"',
    );
    expect(prepared.ctx.CommandTurn).toMatchObject({ kind: "normal", body: "" });
    expect(prepared.ctx.CommandBody).toBe("");
    expect(prepared.ctx.BodyForCommands).toBe("");
    expect(prepared.ctx.RawBody).toBe("");

    const commandParams = buildCommandTestParams(
      prepared.ctx.CommandBody ?? "",
      {
        commands: { text: true },
      },
      prepared.ctx,
    );
    commandParams.sessionEntry = sessionEntry;
    commandParams.sessionStore = { [commandParams.sessionKey]: sessionEntry };
    const result = await maybeHandleResetCommand(commandParams);
    expect(result).toBeNull();
    expect(sessionEntry).toEqual({ sessionId: "voice-session", updatedAt: 1 });
  });

  it("refuses a transcript when UI media admission expires during preflight", async () => {
    mockPersistence();
    const assertClientUploadAllowed = vi.fn(() => {
      if (assertClientUploadAllowed.mock.calls.length === 2) {
        throw new Error("admission expired");
      }
    });
    transcribeAudioAttachments.mockResolvedValueOnce("uncommitted voice");
    const prepared = prepareVoice({
      text: "",
      cfg: { tools: { media: { audio: { echoTranscript: true } } } },
      attachments: { offloadedRefs: [voiceRef()] },
      assertClientUploadAllowed,
    });
    await expect(prepared.readInput()).rejects.toThrow("admission expired");
    expect(transcribeAudioAttachments).toHaveBeenCalledOnce();
    expect(prepared.ctx.Transcript).toBeUndefined();
    expect(assertClientUploadAllowed).toHaveBeenCalledTimes(2);
  });

  it("does not preflight voice attachments for non-chat clients", async () => {
    mockPersistence();
    transcribeAudioAttachments.mockResolvedValueOnce("must not run");
    const prepared = prepareVoice({
      input: createUserTurnInputController(),
      text: "",
      clientInfo: createClientInfo(),
      cfg: { tools: { media: { audio: { echoTranscript: true } } } },
      attachments: { parsedMessage: "hello" },
    });
    await expect(prepared.readInput()).resolves.toMatchObject({ text: "raw message" });
    expect(transcribeAudioAttachments).not.toHaveBeenCalled();
  });

  it.each([
    { native: "all" as const, kept: true },
    { native: undefined, kept: false },
  ])("keeps the transcript of a native upload with native=$native", async ({ native, kept }) => {
    const ref = {
      ...voiceRef("voice.mp3"),
      mimeType: "audio/mpeg",
      nativeAudio: true as const,
      audioUpload: true as const,
    };
    mockTranscript("see you at eight");
    const prepared = prepareVoice({
      text: "typed",
      cfg: { tools: { media: { audio: { native, echoTranscript: true } } } },
      attachments: {
        offloadedRefs: [ref],
        mediaPathOffloads: [
          {
            path: ref.path,
            url: ref.mediaRef,
            contentType: ref.mimeType,
            nativeAudio: true,
            audioUpload: true,
          },
        ],
      },
    });
    const input = await prepared.readInput();
    expect(input?.text?.includes("see you at eight") ?? false).toBe(kept);
    expect(input?.media?.[0]).toMatchObject({ nativeAudio: true, audioUpload: true });
    expect(input?.media?.[0]?.transcribed === true).toBe(kept);
  });

  it("marks only the native upload that was transcribed", async () => {
    const refs = ["first.mp3", "second.mp3"].map((id, sourceIndex) =>
      Object.assign(voiceRef(id), {
        sourceIndex,
        mimeType: "audio/mpeg",
        nativeAudio: true as const,
        audioUpload: true as const,
      }),
    );
    mockTranscript("only the first");
    const prepared = prepareVoice({
      text: "typed",
      cfg: { tools: { media: { audio: { native: "all", echoTranscript: true } } } },
      attachments: {
        offloadedRefs: refs,
        mediaPathOffloads: refs.map((ref) => ({
          path: ref.path,
          url: ref.mediaRef,
          contentType: ref.mimeType,
          nativeAudio: true as const,
          audioUpload: true as const,
        })),
      },
    });
    const input = await prepared.readInput();
    expect(input?.media?.map((fact) => fact.transcribed === true)).toEqual([true, false]);
  });

  it("keeps failed native upload selection for text fallback", async () => {
    const refs = ["first.mp3", "second.mp3"].map((id, sourceIndex) =>
      Object.assign(voiceRef(id), {
        sourceIndex,
        mimeType: "audio/mpeg",
        nativeAudio: true as const,
        audioUpload: true as const,
      }),
    );
    transcribeAudioAttachments.mockImplementationOnce(async ({ ctx }) => {
      ctx.MediaUnderstandingDecisions = [
        { capability: "audio", outcome: "failed", attachments: [] },
      ];
      return undefined;
    });
    const prepared = prepareVoice({
      text: "typed",
      cfg: { tools: { media: { audio: { native: "all", echoTranscript: true } } } },
      attachments: {
        offloadedRefs: refs,
        mediaPathOffloads: refs.map((ref) => ({
          path: ref.path,
          url: ref.mediaRef,
          contentType: ref.mimeType,
          nativeAudio: true as const,
          audioUpload: true as const,
        })),
      },
    });
    const input = await prepared.readInput();
    expect(input?.media?.map((fact) => fact.audioSelectionComplete)).toEqual([true, true]);
    expect(input?.media?.some((fact) => fact.transcribed)).toBe(false);
  });

  it("retains a failed upload selection without inventing a transcript", async () => {
    const refs = [Object.assign(voiceRef("first.ogg"), { sourceIndex: 0, mimeType: "audio/ogg" })];
    const decision = { capability: "audio", outcome: "failed", attachments: [] };
    transcribeAudioAttachments.mockImplementationOnce(async ({ ctx }) => {
      ctx.MediaUnderstandingDecisions = [decision];
      return undefined;
    });
    const prepared = prepareVoice({
      text: "typed",
      cfg: { tools: { media: { audio: { native: "all", echoTranscript: true } } } },
      attachments: {
        offloadedRefs: refs,
        mediaPathOffloads: refs.map((ref) => ({
          path: ref.path,
          url: ref.mediaRef,
          contentType: ref.mimeType,
        })),
      },
    });
    await prepared.readInput();
    expect(prepared.ctx.MediaUnderstandingDecisions).toEqual([decision]);
    expect(prepared.ctx.Transcript).toBeUndefined();
    expect(prepared.ctx.media?.[0]?.transcribed).not.toBe(true);
  });

  it("does not leave an app upload to be transcribed a second time", async () => {
    const refs = ["first.ogg", "second.ogg"].map((id, sourceIndex) =>
      Object.assign(voiceRef(id), { sourceIndex, mimeType: "audio/ogg" }),
    );
    mockTranscript("only the first");
    const prepared = prepareVoice({
      text: "typed",
      cfg: { tools: { media: { audio: { native: "all", echoTranscript: true } } } },
      attachments: {
        offloadedRefs: refs,
        mediaPathOffloads: refs.map((ref) => ({
          path: ref.path,
          url: ref.mediaRef,
          contentType: ref.mimeType,
        })),
      },
    });
    await prepared.readInput();
    expect(prepared.ctx.media?.map((fact) => fact.transcribed === true)).toEqual([true, false]);
    expect(prepared.ctx.MediaUnderstandingTranscriptText).toContain("only the first");
  });
});
