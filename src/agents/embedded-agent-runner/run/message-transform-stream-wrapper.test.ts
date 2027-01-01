import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAssistantMessageEventStream } from "@openclaw/llm-core";
import { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES } from "@openclaw/media-core/constants";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import {
  PROVIDER_CONTEXT_HANDOFF,
  providerAudioOmissions,
  resolveProviderContext,
  type ProviderContext,
  type ProviderStreamOptions,
} from "../../../../packages/ai/src/provider-types.js";
import { applyAttachmentMarkerBudget } from "../../../../packages/media-understanding-common/src/format.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { attachRuntimePromptMediaFacts, type MediaFact } from "../../../media/media-facts.js";
import { captureEnv, setTestEnvValue } from "../../../test-utils/env.js";
import type { StreamFn } from "../../runtime/index.js";
import type { SandboxFsBridge } from "../../sandbox/fs-bridge.js";
import { hydratePromptMediaMessages, materializeProviderContext } from "./images.js";
import { wrapStreamFnWithMessageTransform } from "./message-transform-stream-wrapper.js";

type ProviderContextMaterializer = NonNullable<
  Parameters<typeof wrapStreamFnWithMessageTransform>[2]
>;

const PNG = {
  type: "image" as const,
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAsTAAALEwEAmpwYAAAADUlEQVR4nGP4////KwAJ5gPoxLp9owAAAABJRU5ErkJggg==",
  mimeType: "image/png",
};
const MP4 = Buffer.from("0000001c6674797069736f6d0000000069736f6d0000000000000000", "hex");
const VIDEO = { type: "video", data: MP4.toString("base64"), mimeType: "video/mp4" };
const NO_MODEL_VIDEO_NOTICE =
  "[Video attachment not analyzed: no video-understanding model is configured]";
const LIMIT_VIDEO_NOTICE = "[Video attachment not processed: attachment limit reached]";
type AttachmentMarker = { text: string; consumesMarkerBudget: boolean; videoFactIndex?: number };
const videoMarker = (videoFactIndex: number, text = NO_MODEL_VIDEO_NOTICE): AttachmentMarker => ({
  text,
  consumesMarkerBudget: true,
  videoFactIndex,
});
const fileMarker = (text: string): AttachmentMarker => ({ text, consumesMarkerBudget: true });
const markerSuffix = (markers: AttachmentMarker[]) =>
  applyAttachmentMarkerBudget(markers).join("\n\n");
const imageFact: MediaFact = { kind: "image", contentType: "image/png" };
const videoFact = (overrides: Partial<MediaFact>): MediaFact => ({
  kind: "video",
  contentType: "video/mp4",
  ...overrides,
});
const managedVideo = (name: string, overrides: Partial<MediaFact> = {}) =>
  videoFact({ sizeBytes: MP4.length, url: `media://inbound/${name}.mp4`, ...overrides });
const imageVideoFacts = (video: Partial<MediaFact>) => [imageFact, videoFact(video), imageFact];
const text = (value: string) => ({ type: "text" as const, text: value });
const persistedVideo = (media = [videoFact({ path: "/workspace/clip.mp4" })]) => ({
  role: "user" as const,
  content: "inspect",
  timestamp: 1,
  __openclaw: { media },
});
const imagePair = (label: string, timestamp: number, media?: MediaFact[]) => ({
  role: "user" as const,
  content: [text(label), PNG, { ...PNG }],
  timestamp,
  __openclaw: {
    ...(media ? { media } : {}),
    mediaImageBlockFactIndexes: [0, 2],
    mediaImageLayout: {
      slots: [0, 2].map((factIndex) => ({ kind: "inline" as const, factIndex })),
    },
  },
});
function sandboxBridge(readFile: SandboxFsBridge["readFile"]): SandboxFsBridge {
  return {
    resolvePath: ({ filePath }: { filePath: string }) => ({
      containerPath: filePath,
      relativePath: filePath.replace(/^\//, ""),
    }),
    readFile,
  } as unknown as SandboxFsBridge;
}
const sandboxMaterializer =
  (bridge: SandboxFsBridge): ProviderContextMaterializer =>
  (input) =>
    materializeProviderContext({
      ...input,
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge },
    });

describe("direct provider context handoff", () => {
  it("keeps canonical omissions while materializing persisted and current facts in order", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-provider-video-"));
    const env = captureEnv(["OPENCLAW_STATE_DIR"]);
    try {
      setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
      const inbound = path.join(stateDir, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      for (const name of ["old", "recent", "steer"]) {
        await fs.writeFile(path.join(inbound, `${name}.mp4`), MP4);
      }
      const historical = imagePair(
        "historical",
        1,
        imageVideoFacts(
          managedVideo("old", {
            contentType: "application/octet-stream",
            hydrationSuppressed: true,
          }),
        ),
      );
      const recent = attachRuntimePromptMediaFacts(
        imagePair("recent", 2),
        imageVideoFacts(managedVideo("recent", { hydrationSuppressed: true })),
      );
      const steer = attachRuntimePromptMediaFacts(
        {
          role: "user" as const,
          content: [text("steer"), { ...PNG }],
          timestamp: 3,
          __openclaw: { mediaImageBlockFactIndexes: [1] },
        },
        [managedVideo("steer"), imageFact],
      );
      const missingHistorical = {
        ...persistedVideo([videoFact({ url: "media://inbound/missing.mp4" })]),
        content: "missing historical",
        timestamp: 2,
      };
      const canonicalMessages = await hydratePromptMediaMessages(
        [historical, missingHistorical, recent, steer],
        {
          workspaceDir: stateDir,
          model: { input: ["text", "image"] },
        },
      );
      const context = {
        systemPrompt: "system",
        messages: canonicalMessages,
        tools: [],
      } as Parameters<StreamFn>[1];
      const originalJson = JSON.stringify(context);
      expect(originalJson).toContain("provider does not support native video");
      const model = {
        id: "canonical",
        provider: "direct",
        api: "test",
        input: ["text", "image"],
      } as Parameters<StreamFn>[0];

      let providerContext: Promise<ProviderContext> | undefined;
      let providerOptions: ProviderStreamOptions | undefined;
      const direct = vi.fn<StreamFn>((_model, canonical, options) => {
        providerOptions = options;
        providerContext = resolveProviderContext(canonical, options);
        return createAssistantMessageEventStream();
      });
      const materialize = vi.fn<ProviderContextMaterializer>((input) =>
        materializeProviderContext({ ...input, workspaceDir: stateDir }),
      );
      const wrapped = wrapStreamFnWithMessageTransform(direct, (messages) => messages, materialize);
      void wrapped(model, context, {});
      const resolved = await providerContext;

      expect(resolved?.messages.map((message) => message.content)).toEqual([
        [text("historical"), PNG, VIDEO, { ...PNG }],
        [text("missing historical"), text("(video omitted: source unavailable)")],
        [text("recent"), PNG, VIDEO, { ...PNG }],
        [text("steer"), VIDEO, { ...PNG }],
      ]);
      for (const message of resolved?.messages.slice(2) ?? []) {
        expect(message).not.toHaveProperty("__openclaw");
        expect(Object.getOwnPropertySymbols(message)).toEqual([]);
      }
      expect(JSON.stringify(resolved)).not.toContain(stateDir);
      expect(JSON.stringify(context)).toBe(originalJson);
      expect(providerOptions?.[PROVIDER_CONTEXT_HANDOFF]?.hasAudio?.()).toBe(false);
      await expect(providerOptions?.[PROVIDER_CONTEXT_HANDOFF]?.()).resolves.toBe(resolved);
      expect(materialize).toHaveBeenCalledTimes(1);
      const history = {
        role: "user" as const,
        timestamp: 1,
        content: "",
        __openclaw: {
          media: [{ nativeAudio: true, contentType: "audio/wav", path: "/workspace/old.wav" }],
        },
      };
      const followUp = { role: "user" as const, content: "next", timestamp: 2 };
      const probe = wrapStreamFnWithMessageTransform(
        (_model, _context, options: ProviderStreamOptions | undefined) => {
          expect(options?.[PROVIDER_CONTEXT_HANDOFF]?.hasAudio?.()).toBe(true);
          return createAssistantMessageEventStream();
        },
        (messages) => messages,
        materialize,
      );
      void probe(model, { messages: [history, followUp] }, {});
      attachRuntimePromptMediaFacts(followUp, [
        { nativeAudio: true, contentType: "audio/wav", path: "/workspace/current.wav" },
      ]);
      void probe(model, { messages: [followUp] }, {});
      expect(materialize).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("rejects abort after a bounded sandbox read before later dispatch", async () => {
    const readStarted = createDeferred();
    const readFinished = createDeferred<Buffer>();
    const bridge = sandboxBridge(
      vi.fn(async () => {
        readStarted.resolve();
        return await readFinished.promise;
      }),
    );
    const controller = new AbortController();
    const resolving = sandboxMaterializer(bridge)({
      context: { systemPrompt: "system", messages: [persistedVideo()], tools: [] },
      signal: controller.signal,
    });
    let dispatched = false;
    const dispatching = resolving.then(() => {
      dispatched = true;
    });
    await readStarted.promise;
    controller.abort(new Error("test abort"));
    readFinished.resolve(MP4);
    await expect(dispatching).rejects.toThrow("test abort");
    expect(dispatched).toBe(false);
  });

  it("marks missing audio on text-only replay without loading it or using captions", async () => {
    const readFile = vi.fn(async () => MP4);
    const media = [
      {
        path: "/workspace/note.wav",
        nativeAudio: true as const,
        contentType: "audio/wav",
        audioCaption: "display only",
      },
    ];
    const first = { role: "user" as const, content: "", timestamp: 1, __openclaw: { media } };
    const messages = [
      first,
      { ...first, content: "typed" },
      { role: "user" as const, content: "follow-up", timestamp: 2 },
    ];
    const settings = {
      workspaceDir: "/workspace",
      model: { input: ["text"] },
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
    };
    const replay = await hydratePromptMediaMessages(messages, settings);
    const omitted = text("(audio omitted: model does not support audio input)");
    expect(replay.map((m) => (m.role === "user" ? m.content : null))).toEqual([
      [omitted],
      [text("typed"), omitted],
      "follow-up",
    ]);
    expect(await hydratePromptMediaMessages(replay, settings)).toEqual(replay);
    const capable = await hydratePromptMediaMessages(replay, {
      ...settings,
      supportsNativeAudio: true,
    });
    expect(capable[1]).toMatchObject({ content: [text("typed")] });
    expect(readFile).not.toHaveBeenCalled();
    await expect(
      materializeProviderContext({
        ...settings,
        supportsNativeAudio: true,
        context: { messages: [first] },
      }),
    ).rejects.toThrow(/Record audio/);
    const upload = { ...first, __openclaw: { media: [{ ...media[0], audioUpload: true }] } };
    await expect(
      materializeProviderContext({
        ...settings,
        supportsNativeAudio: true,
        context: { messages: [upload] },
      }),
    ).rejects.toThrow(/attach the original audio file again/i);
  });

  it("prioritizes current human audio and requested reads over older recordings", async () => {
    const { createReadAudioReceiver, fitsReadAudioTurn } = await import("../../read-audio.js");
    const { signal } = new AbortController();
    const wav = Buffer.from(
      "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
      "hex",
    );
    const readFile = vi.fn(async () => wav);
    const media = (sizeBytes: number): MediaFact[] => [
      { nativeAudio: true, contentType: "audio/wav", path: "/workspace/clip.wav", sizeBytes },
    ];
    const user = (sizeBytes: number) => ({
      role: "user" as const,
      timestamp: 1,
      content: "",
      __openclaw: { media: media(sizeBytes) },
    });
    const persistent = new AbortController().signal;
    const pinned = expectDefined(
      createReadAudioReceiver(persistent, true, "pending"),
      "persistent reader",
    );
    const resume = (messages: Parameters<StreamFn>[1]["messages"]) =>
      materializeProviderContext({
        context: { messages },
        workspaceDir: "/workspace",
        sandbox: { root: "/workspace", bridge: sandboxBridge(async () => wav) },
        readAudioOwner: persistent,
        supportsNativeAudio: true,
        preserveAudioHistory: true,
      });
    const history = [user(wav.length), user(wav.length)];
    await resume(history);
    expect(pinned.remainingBytes?.()).toBe(MAX_AUDIO_BYTES - 2 * wav.length);
    const pending = pinned({ data: wav, mimeType: "audio/wav" });
    const limit = MAX_AUDIO_BYTES - 3 * wav.length;
    expect(fitsReadAudioTurn(persistent, media(limit))).toBe(true);
    expect(fitsReadAudioTurn(persistent, media(limit + 1))).toBe(false);
    const delayed = {
      role: "toolResult" as const,
      toolName: "code_mode",
      toolCallId: "waiting",
      content: [pending],
      timestamp: 3,
      isError: true,
    };
    await resume(history);
    expect(pinned.remainingBytes?.()).toBe(limit);
    await resume([...history, delayed]);
    expect(pinned.remainingBytes?.()).toBe(MAX_AUDIO_BYTES - 2 * wav.length);
    expect((await resume([{ ...delayed, isError: false }])).messages).toHaveLength(1);
    const capture = expectDefined(createReadAudioReceiver(signal, true, true), "audio receiver");
    const block = capture({ data: wav, mimeType: "audio/wav", path: "private.wav" });
    const context = {
      messages: [
        user(MAX_AUDIO_BYTES - wav.length),
        user(wav.length),
        {
          role: "toolResult" as const,
          toolName: "read",
          toolCallId: "clip",
          timestamp: 2,
          isError: false,
          content: [block],
        },
      ],
    };
    const project = () =>
      materializeProviderContext({
        context,
        readAudioOwner: signal,
        inputTransforms: [{ from: "private", to: "public" }],
        workspaceDir: "/workspace",
        supportsNativeAudio: true,
        sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      });
    const { messages } = await project();
    const audio = { type: "audio", data: wav.toString("base64"), mimeType: "audio/wav" };
    expect(messages.map((m) => m.content)).toEqual([
      [text("(audio omitted: recording history limit reached)")],
      [audio],
      [block],
      [text('Recording from tool result clip ("public.wav"):'), audio],
    ]);
    expect(readFile).toHaveBeenCalledTimes(1);
    const replay = (await project()).messages.at(-1)?.content;
    const replayed = Array.isArray(replay) && replay.find((part) => part.type === "audio");
    if (!replayed) {
      throw new Error("Missing replayed recording");
    }
    expectDefined(providerAudioOmissions.get(replayed), "provider omission")();
    await project();
    expect(capture.remainingBytes?.()).toBe(MAX_AUDIO_BYTES - 2 * wav.length);
  });

  it("allows a shorter retry when human audio displaced the first read", async () => {
    const { createReadAudioReceiver } = await import("../../read-audio.js");
    const { signal } = new AbortController();
    const capture = expectDefined(
      createReadAudioReceiver(signal, true, "pending"),
      "audio receiver",
    );
    const wav = Buffer.from(
      "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
      "hex",
    );
    const user = {
      role: "user" as const,
      content: "",
      timestamp: 1,
      __openclaw: {
        media: [
          {
            nativeAudio: true,
            contentType: "audio/wav",
            path: "/workspace/current.wav",
            sizeBytes: wav.length,
          },
        ],
      },
    };
    const read = (data: Buffer) => ({
      role: "toolResult" as const,
      toolName: "read",
      toolCallId: String(data.length),
      timestamp: 2,
      isError: false,
      content: [capture({ data, mimeType: "audio/wav" })],
    });
    const project = (messages: Parameters<StreamFn>[1]["messages"]) =>
      materializeProviderContext({
        context: { messages },
        workspaceDir: "/workspace",
        supportsNativeAudio: true,
        readAudioOwner: signal,
        sandbox: { root: "/workspace", bridge: sandboxBridge(async () => wav) },
      });
    expect(capture.available?.()).toBe(false);
    await project([user]);
    expect(capture.available?.()).toBe(true);
    const large = read(Buffer.alloc(MAX_AUDIO_BYTES));
    const retry = await project([user, large, read(wav)]);
    expect(JSON.stringify(retry.messages.slice(1))).toContain("Audio omitted");
    expect(retry.messages.at(-1)).toMatchObject({
      content: expect.arrayContaining([
        { type: "audio", mimeType: "audio/wav", data: wav.toString("base64") },
      ]),
    });
  });

  it.each([false, true])(
    "reserves audio for the current recording before reading older clips (shared message: %s)",
    async (shared) => {
      const wav = Buffer.from(
        "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
        "hex",
      );
      const readFile = vi.fn(async () => wav);
      const fact = (name: string, sizeBytes?: number): MediaFact => ({
        nativeAudio: true,
        contentType: "audio/wav",
        path: `/workspace/${name}.wav`,
        sizeBytes,
        audioCaption: "display-only",
      });
      const clip = (...media: MediaFact[]) => ({
        role: "user" as const,
        timestamp: 1,
        content: "",
        __openclaw: { media },
      });
      const remaining = MAX_AUDIO_BYTES - wav.length;
      const history = shared
        ? [clip(fact("old", remaining), fact("recent", remaining))]
        : [clip(fact("old", MAX_AUDIO_BYTES)), clip(fact("recent"))];
      const context = { messages: [...history, clip(fact("current", wav.length))] };
      const { messages } = await materializeProviderContext({
        context,
        workspaceDir: "/workspace",
        supportsNativeAudio: true,
        sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      });
      const audio = { type: "audio", data: wav.toString("base64"), mimeType: "audio/wav" };
      const omitted = text("(audio omitted: recording history limit reached)");
      expect(messages.map((m) => m.content)).toEqual(
        shared ? [[omitted, audio], [audio]] : [[omitted], [audio], [audio]],
      );
      expect(readFile).toHaveBeenCalledTimes(2);
      expect(readFile).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ filePath: "/workspace/current.wav" }),
      );
      expect(readFile).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          filePath: "/workspace/recent.wav",
          maxBytes: MAX_AUDIO_BYTES - wav.length,
        }),
      );
      expect(JSON.stringify(messages)).not.toContain("display-only");
    },
  );

  it("retains literal omission text with a recording when rebuilding provider input", async () => {
    const literal = "(audio omitted: model does not support audio input)";
    const wav = Buffer.from(
      "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
      "hex",
    );
    const settings = {
      workspaceDir: "/workspace",
      model: { input: ["text"] },
      sandbox: { root: "/workspace", bridge: sandboxBridge(async () => wav) },
    };
    const message = {
      role: "user" as const,
      timestamp: 1,
      content: literal,
      __openclaw: {
        media: [
          { nativeAudio: true as const, contentType: "audio/wav", path: "/workspace/voice.wav" },
        ],
      },
    };
    const canonical = await hydratePromptMediaMessages([message], settings);
    const replay = await hydratePromptMediaMessages(canonical, settings);
    expect(replay).toEqual(canonical);
    const { messages } = await materializeProviderContext({
      ...settings,
      supportsNativeAudio: true,
      context: { messages: replay.filter((m) => m.role === "user") },
    });
    expect(messages[0]?.content).toEqual([
      text(literal),
      { type: "audio", mimeType: "audio/wav", data: wav.toString("base64") },
    ]);
  });

  it("skips unsupported video reads on audio-capable text follow-ups", async () => {
    const readFile = vi.fn(async () => MP4);
    const input = {
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: {
        messages: [persistedVideo(), { role: "user" as const, content: "continue", timestamp: 2 }],
      },
      supportsNativeAudio: true,
      supportsNativeVideo: false,
    };
    const audioRoute = await materializeProviderContext(input);
    expect(readFile).not.toHaveBeenCalled();
    expect(audioRoute.messages[0]?.content).toEqual([
      text("inspect"),
      text("(video omitted: provider does not support native video)"),
    ]);
    const videoRoute = await materializeProviderContext({ ...input, supportsNativeVideo: true });
    expect(videoRoute.messages[0]?.content).toEqual([text("inspect"), VIDEO]);
    expect(readFile).toHaveBeenCalledOnce();
  });

  it("applies one aggregate byte budget to persisted videos before reading", async () => {
    const readFile = vi.fn(async () => MP4);
    const bridge = sandboxBridge(readFile);
    const current = persistedVideo([
      videoFact({ path: "/workspace/first.mp4", sizeBytes: MP4.length }),
      videoFact({ path: "/workspace/second.mp4", sizeBytes: MAX_VIDEO_BYTES }),
    ]);
    const resolved = await sandboxMaterializer(bridge)({
      context: { systemPrompt: "system", messages: [current], tools: [] },
    });
    expect(resolved.messages[0]?.content).toEqual([
      text("inspect"),
      VIDEO,
      text("(video omitted: native video byte limit exceeded)"),
    ]);
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("strips the superseded no-model video notice when the provider receives the clip", async () => {
    const readFile = vi.fn(async () => MP4);
    const markers = [videoMarker(0)];
    const message = {
      ...persistedVideo(),
      content: `inspect\n\n${markerSuffix(markers)}`,
      __openclaw: {
        media: [videoFact({ path: "/workspace/clip.mp4" })],
        mediaAttachmentMarkers: markers,
      },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [message] },
      supportsNativeVideo: true,
    });
    expect(resolved.messages[0]?.content).toEqual([text("inspect"), VIDEO]);
  });

  it("reconciles the active turn from runtime marker provenance when the message carries none", async () => {
    const readFile = vi.fn(async () => MP4);
    const markers = [videoMarker(0)];
    const message = {
      ...persistedVideo(),
      content: `inspect\n\n${markerSuffix(markers)}`,
      __openclaw: { media: [videoFact({ path: "/workspace/clip.mp4" })] },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [message] },
      supportsNativeVideo: true,
      mediaAttachmentMarkers: markers,
    });
    expect(resolved.messages[0]?.content).toEqual([text("inspect"), VIDEO]);
  });

  it("does not apply runtime marker provenance to earlier history turns", async () => {
    const readFile = vi.fn(async () => MP4);
    const markers = [videoMarker(0)];
    const history = {
      ...persistedVideo(),
      content: `older\n\n${markerSuffix(markers)}`,
      __openclaw: { media: [videoFact({ path: "/workspace/older.mp4" })] },
    };
    const active = {
      ...persistedVideo(),
      content: `inspect\n\n${markerSuffix(markers)}`,
      __openclaw: { media: [videoFact({ path: "/workspace/clip.mp4" })] },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [history, active] },
      supportsNativeVideo: true,
      mediaAttachmentMarkers: markers,
    });
    expect(resolved.messages[0]?.content).toEqual([
      text(`older\n\n${NO_MODEL_VIDEO_NOTICE}`),
      VIDEO,
    ]);
    expect(resolved.messages[1]?.content).toEqual([text("inspect"), VIDEO]);
  });

  it("reconciles every clip's notice when the provider delivers all clips", async () => {
    const readFile = vi.fn(async () => MP4);
    const markers = [videoMarker(0), videoMarker(1, LIMIT_VIDEO_NOTICE)];
    const message = {
      role: "user" as const,
      content: `inspect\n\n${markerSuffix(markers)}`,
      timestamp: 1,
      __openclaw: {
        media: [
          videoFact({ path: "/workspace/first.mp4" }),
          videoFact({ path: "/workspace/second.mp4" }),
        ],
        mediaAttachmentMarkers: markers,
      },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [message] },
      supportsNativeVideo: true,
    });
    expect(resolved.messages[0]?.content).toEqual([text("inspect"), VIDEO, VIDEO]);
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it("keeps the no-model explanation on a text-only provider that receives no clip", async () => {
    const readFile = vi.fn(async () => MP4);
    const markers = [videoMarker(0)];
    const message = {
      ...persistedVideo(),
      content: `inspect\n\n${markerSuffix(markers)}`,
      __openclaw: {
        media: [videoFact({ path: "/workspace/clip.mp4" })],
        mediaAttachmentMarkers: markers,
      },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [message] },
      supportsNativeVideo: false,
    });
    expect(resolved.messages[0]?.content).toEqual([
      text(`inspect\n\n${NO_MODEL_VIDEO_NOTICE}`),
      text("(video omitted: provider does not support native video)"),
    ]);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("drops a notice-only text block after reconciliation", async () => {
    const readFile = vi.fn(async () => MP4);
    const markers = [videoMarker(0)];
    const message = {
      ...persistedVideo(),
      content: markerSuffix(markers),
      __openclaw: {
        media: [videoFact({ path: "/workspace/clip.mp4" })],
        mediaAttachmentMarkers: markers,
      },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [message] },
      supportsNativeVideo: true,
    });
    expect(resolved.messages[0]?.content).toEqual([VIDEO]);
  });

  it("keeps analysis-failure notices while reconciling superseded video notices", async () => {
    const readFile = vi.fn(async () => MP4);
    const failureNotice = "[Video attachment could not be analyzed]";
    const markers = [videoMarker(0), fileMarker(failureNotice)];
    const message = {
      ...persistedVideo(),
      content: `inspect\n\n${markerSuffix(markers)}`,
      __openclaw: {
        media: [videoFact({ path: "/workspace/clip.mp4" })],
        mediaAttachmentMarkers: markers,
      },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [message] },
      supportsNativeVideo: true,
    });
    expect(resolved.messages[0]?.content).toEqual([text(`inspect\n\n${failureNotice}`), VIDEO]);
  });

  it("preserves sender text that quotes the notice verbatim", async () => {
    const readFile = vi.fn(async () => MP4);
    const markers = [videoMarker(0)];
    const caption = `please explain "${NO_MODEL_VIDEO_NOTICE}"`;
    const message = {
      ...persistedVideo(),
      content: `${caption}\n\n${markerSuffix(markers)}`,
      __openclaw: {
        media: [videoFact({ path: "/workspace/clip.mp4" })],
        mediaAttachmentMarkers: markers,
      },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [message] },
      supportsNativeVideo: true,
    });
    expect(resolved.messages[0]?.content).toEqual([text(caption), VIDEO]);
  });

  it("keeps the no-model explanation when no clip reaches the model", async () => {
    const readFile = vi.fn(async () => MP4);
    const markers = [videoMarker(0)];
    const message = {
      ...persistedVideo(),
      content: `inspect\n\n${markerSuffix(markers)}`,
      __openclaw: {
        media: [videoFact({ path: "/workspace/clip.mp4", sizeBytes: MAX_VIDEO_BYTES + 1 })],
        mediaAttachmentMarkers: markers,
      },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [message] },
      supportsNativeVideo: true,
    });
    expect(resolved.messages[0]?.content).toEqual([
      text(`inspect\n\n${NO_MODEL_VIDEO_NOTICE}`),
      text("(video omitted: native video byte limit exceeded)"),
    ]);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("recomputes the skip summary after reconciling every delivered clip", async () => {
    const readFile = vi.fn(async () => MP4);
    const markers = Array.from({ length: 6 }, (_, index) => videoMarker(index));
    const media = Array.from({ length: 6 }, (_, index) =>
      videoFact({ path: `/workspace/clip-${index}.mp4` }),
    );
    const message = {
      role: "user" as const,
      content: `inspect\n\n${markerSuffix(markers)}`,
      timestamp: 1,
      __openclaw: { media, mediaAttachmentMarkers: markers },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [message] },
      supportsNativeVideo: true,
    });
    expect(resolved.messages[0]?.content).toEqual([
      text("inspect"),
      VIDEO,
      VIDEO,
      VIDEO,
      VIDEO,
      VIDEO,
      VIDEO,
    ]);
    expect(readFile).toHaveBeenCalledTimes(6);
  });

  it("recomputes overflow while keeping surviving file markers", async () => {
    const readFile = vi.fn(async () => MP4);
    const fileMarkers = Array.from({ length: 4 }, (_, index) => fileMarker(`[file ${index}]`));
    const markers = [...fileMarkers, videoMarker(0), videoMarker(1, LIMIT_VIDEO_NOTICE)];
    const message = {
      role: "user" as const,
      content: `inspect\n\n${markerSuffix(markers)}`,
      timestamp: 1,
      __openclaw: {
        media: [
          videoFact({ path: "/workspace/first.mp4" }),
          videoFact({ path: "/workspace/second.mp4" }),
        ],
        mediaAttachmentMarkers: markers,
      },
    };
    const resolved = await materializeProviderContext({
      workspaceDir: "/workspace",
      sandbox: { root: "/workspace", bridge: sandboxBridge(readFile) },
      context: { messages: [message] },
      supportsNativeVideo: true,
    });
    expect(resolved.messages[0]?.content).toEqual([
      text(`inspect\n\n${markerSuffix(fileMarkers)}`),
      VIDEO,
      VIDEO,
    ]);
  });

  it("keeps the early video notice in canonical hydration for routes without provider handoff", async () => {
    const markers = [videoMarker(0)];
    const message = {
      ...persistedVideo(),
      content: `inspect\n\n${markerSuffix(markers)}`,
      __openclaw: {
        media: [videoFact({ path: "/workspace/clip.mp4" })],
        mediaAttachmentMarkers: markers,
      },
    };
    const hydrated = await hydratePromptMediaMessages([message], {
      workspaceDir: "/workspace",
      model: { input: ["text"] },
    });
    expect(hydrated[0]?.content).toEqual([
      text(`inspect\n\n${NO_MODEL_VIDEO_NOTICE}`),
      text("(video omitted: provider does not support native video)"),
    ]);
  });

  it("does no I/O for a nonconsumer and reloads each opted-in physical call", async () => {
    const readFile = vi.fn(async () => MP4);
    const bridge = sandboxBridge(readFile);
    const context = { systemPrompt: "system", messages: [persistedVideo()], tools: [] };
    const model = { id: "test", provider: "test", api: "test", input: ["text", "image"] };
    const materialize = sandboxMaterializer(bridge);
    const nonconsumer = vi.fn<StreamFn>(() => createAssistantMessageEventStream());
    void wrapStreamFnWithMessageTransform(nonconsumer, (messages) => messages, materialize)(
      model as Parameters<StreamFn>[0],
      context,
      {},
    );
    expect(readFile).not.toHaveBeenCalled();

    let resolved: Promise<ProviderContext> | undefined;
    const consumer = vi.fn<StreamFn>((_model, canonical, options) => {
      resolved = resolveProviderContext(canonical, options);
      return createAssistantMessageEventStream();
    });
    const wrapped = wrapStreamFnWithMessageTransform(consumer, (messages) => messages, materialize);
    const consume = async () => {
      void wrapped(model as Parameters<StreamFn>[0], context, {});
      await resolved;
    };
    await consume();
    await consume();
    expect(readFile).toHaveBeenCalledTimes(2);
  });
});

it("hands only the current attempt's accepted read to the audio provider after parallel replies", async () => {
  const { createReadAudioReceiver } = await import("../../read-audio.js");
  const { signal } = new AbortController();
  expect(createReadAudioReceiver(signal, false, true)).toBeUndefined();
  expect(createReadAudioReceiver(signal, true, false)).toBeUndefined();
  const capture = expectDefined(createReadAudioReceiver(signal, true, true), "audio receiver");
  const clip = capture({ data: Buffer.from("clip"), mimeType: "audio/wav" });
  const message = {
    role: "toolResult" as const,
    toolCallId: "read-one",
    toolName: "read",
    content: [clip],
    isError: false,
    timestamp: 1,
  };
  const context = {
    messages: [message, { ...message, toolCallId: "read-two", content: [{ ...clip }] }],
  };
  const project = (
    input: Parameters<typeof materializeProviderContext>[0]["context"],
    readAudioOwner = signal,
  ) =>
    materializeProviderContext({
      context: input,
      readAudioOwner,
      workspaceDir: "/workspace",
      supportsNativeAudio: true,
    });
  const attached = await project(context, signal);
  expect(attached.messages).toEqual([
    ...context.messages,
    {
      role: "user",
      readAudio: true,
      synthetic: true,
      timestamp: 1,
      content: [
        text("Recording from tool result read-one:"),
        { type: "audio", mimeType: "audio/wav", data: "Y2xpcA==" },
      ],
    },
  ]);
  expect(await project(context, new AbortController().signal)).toBe(context);
  expect((await project(structuredClone(context))).messages).toEqual(context.messages);
  expect((await project({ messages: [{ ...message, isError: true }] })).messages).toHaveLength(1);
  clip.text = "Replaced by middleware";
  expect(await project(context, signal)).toBe(context);
});
