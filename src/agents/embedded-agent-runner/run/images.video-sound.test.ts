import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { expect, it, onTestFinished, vi } from "vitest";
import { convertProviderResponsesMessages } from "../../../../packages/ai/src/transports/openai-responses-replay-messages-internal.js";
import { getMediaDir } from "../../../media/store.js";
import { createReadAudioReceiver } from "../../read-audio.js";
import {
  createAssistant,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { createVideoViewTool, prepareVideoView } from "../../tools/video-view-tool.js";
import { materializeProviderContext } from "./images.js";

const sound = vi.hoisted(() => ({ bytes: Buffer.from("SPOKEN-CUE"), decode: [] as boolean[] }));
// mock-isolation: these tests own sound admission and request projection; FFmpeg must not run.
vi.mock("../../../media/video-view.js", () => ({
  readVideoPage: async (_bytes: Buffer, args: { modalities?: string[] }, audio: boolean) => {
    sound.decode.push(audio);
    return {
      metadata: { hasAudio: true },
      frames: args.modalities?.length === 1 ? [] : [{ time: 0, data: "AQ==" }],
      audio: sound.bytes,
    };
  },
}));

const model = { ...testModel, api: "openai-responses" as const, input: ["text", "image"] as const };

type Block = { type: string; text?: string };

// The host releases recordings only when Settings → Labs → Audio recordings is on.
const videoTool = (owner: AbortSignal, audioRecordings = true) =>
  createVideoViewTool(owner, createReadAudioReceiver(owner, audioRecordings, true));

async function send(
  calls: { id: string; modalities?: string[]; finalize?: (content: Block[]) => Block[] }[],
  audioRecordings = true,
) {
  const owner = new AbortController().signal;
  const tool = videoTool(owner, audioRecordings);
  const source_ref = prepareVideoView(owner, true)
    .offer("movie", async () => Buffer.alloc(1))
    .text.split("source_ref=")[1]
    ?.split(".")[0];
  const results = [];
  for (const { id, modalities, finalize } of calls) {
    const { content } = await tool.execute(id, { source_ref, modalities });
    results.push({
      role: "toolResult" as const,
      toolCallId: id,
      toolName: "video_view",
      isError: false,
      timestamp: 2,
      content: finalize ? finalize(content) : content,
    });
  }
  const assistant = createAssistant(
    model as never,
    calls.map(({ id }) => ({ type: "toolCall" as const, id, name: "video_view", arguments: {} })),
    "toolUse",
  );
  const context = await materializeProviderContext({
    context: { messages: [assistant, ...results] as never, tools: [tool] },
    workspaceDir: process.cwd(),
    supportsNativeAudio: true,
    readAudioOwner: audioRecordings ? owner : undefined,
    videoViewOwner: owner,
  });
  return JSON.stringify(
    convertProviderResponsesMessages(model as never, context, new Set([model.provider]), {
      providerInput: ["text", "image", "audio"],
    }),
  );
}

it("sends the sound of an unchanged result", async () => {
  expect(await send([{ id: "call_a" }])).toContain(sound.bytes.toString("base64"));
});

it.each([
  {
    name: "a text-only replacement that keeps the sound note",
    finalize: (content: Block[]) => content.filter((block) => block.type === "text"),
  },
  {
    name: "frames removed in place",
    finalize: (content: Block[]) => {
      content.splice(
        content.findIndex((block) => block.type === "image"),
        1,
      );
      return content;
    },
  },
  {
    name: "a copied audio-only result",
    modalities: ["audio"],
    finalize: (content: Block[]) => [...content],
  },
  {
    name: "metadata text rewritten in place",
    finalize: (content: Block[]) => {
      content[0]!.text = "hidden by policy";
      return content;
    },
  },
  {
    name: "a frame blanked in place",
    finalize: (content: Block[]) => {
      (content.find((block) => block.type === "image") as { data?: string }).data = "AA==";
      return content;
    },
  },
])("withholds sound after $name", async ({ finalize, modalities }) => {
  const wire = await send([{ id: "call_a", modalities, finalize }]);
  expect(wire).not.toContain(sound.bytes.toString("base64"));
  expect(wire).toContain("Video sound from tool result call_a was not sent");
});

it("charges video sound to the request audio budget, first read first", async () => {
  const small = sound.bytes;
  sound.bytes = Buffer.alloc(Math.floor(MAX_AUDIO_BYTES * 0.6), 1);
  try {
    const wire = await send([{ id: "call_old" }, { id: "call_new" }]);
    expect(wire.match(/"type":"input_audio"/g)).toHaveLength(1);
    expect(wire).toContain("Recording from tool result call_old:");
    expect(wire).toContain("Audio omitted: recording limit reached");
  } finally {
    sound.bytes = small;
  }
});

it("sends video sound once, as user audio after the whole tool result batch", async () => {
  const wire = JSON.parse(await send([{ id: "call_a" }, { id: "call_b" }])) as {
    type: string;
    role?: string;
  }[];
  expect(wire.map((item) => item.type)).toEqual([
    "function_call",
    "function_call",
    "function_call_output",
    "function_call_output",
    "message",
  ]);
  expect(wire[4]?.role).toBe("user");
  expect(JSON.stringify(wire.slice(0, 4))).not.toContain(sound.bytes.toString("base64"));
  expect(JSON.stringify(wire[4]).match(/"type":"input_audio"/g)).toHaveLength(2);
});

it("keeps only pictures while Audio recordings is off", async () => {
  sound.decode.length = 0;
  const wire = await send([{ id: "call_a" }], false);
  expect(sound.decode).toEqual([false]);
  expect(wire).toContain("input_image");
  expect(wire).not.toContain("input_audio");
  expect(wire).not.toContain(sound.bytes.toString("base64"));
});

// Production order: the receiver is pending until the first request is projected.
it.each([true, false])(
  "releases video sound only with Audio recordings on (%s)",
  async (enabled) => {
    await mkdir(path.join(getMediaDir(), "inbound"), { recursive: true });
    // A bare ftyp box is enough for the loader to classify the file as MP4.
    await writeFile(
      path.join(getMediaDir(), "inbound", "sound.mp4"),
      Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex"),
    );
    const owner = new AbortController().signal;
    const tool = createVideoViewTool(owner, createReadAudioReceiver(owner, enabled, "pending"));
    const message = {
      role: "user" as const,
      content: "inspect",
      timestamp: 1,
      __openclaw: {
        mediaSourceRecorded: true,
        media: [{ kind: "video", url: "media://inbound/sound.mp4", contentType: "video/mp4" }],
      },
    };
    const request = (messages: unknown[]) =>
      materializeProviderContext({
        context: { messages, tools: [tool] } as never,
        workspaceDir: process.cwd(),
        supportsNativeAudio: true,
        readAudioOwner: enabled ? owner : undefined,
        videoViewOwner: owner,
      });
    const offer = JSON.stringify((await request([message])).messages);
    expect(offer).toContain(
      enabled ? "Frames and audio available." : "Frames only; audio input unavailable.",
    );
    sound.decode.length = 0;
    const source_ref = /source_ref=([0-9a-f]+)/.exec(offer)?.[1];
    const { content } = await tool.execute("call_a", { source_ref });
    expect(sound.decode).toEqual([enabled]);
    const next = await request([
      message,
      createAssistant(
        model as never,
        [{ type: "toolCall" as const, id: "call_a", name: "video_view", arguments: {} }],
        "toolUse",
      ),
      {
        role: "toolResult",
        toolCallId: "call_a",
        toolName: "video_view",
        isError: false,
        timestamp: 2,
        content,
      },
    ]);
    expect(JSON.stringify(next.messages).includes(sound.bytes.toString("base64"))).toBe(enabled);
    const fresh = await request([...next.messages, message]);
    expect(JSON.stringify(fresh.messages)).not.toContain(sound.bytes.toString("base64"));
    const ref = /source_ref=([0-9a-f]+)/.exec(JSON.stringify(fresh.messages.at(-1)))?.[1];
    const original = sound.bytes;
    sound.bytes = Buffer.from("SECOND-CUE");
    onTestFinished(() => {
      sound.bytes = original;
    });
    const second = await tool.execute("call_b", { source_ref: ref });
    expect(sound.decode).toEqual([enabled, enabled]);
    const mixed = await request([
      ...next.messages,
      message,
      createAssistant(
        model as never,
        [{ type: "toolCall", id: "call_b", name: "video_view", arguments: {} }],
        "toolUse",
      ),
      {
        role: "toolResult",
        toolCallId: "call_b",
        toolName: "video_view",
        isError: false,
        timestamp: 3,
        content: second.content,
      },
    ]);
    const wire = JSON.stringify(
      convertProviderResponsesMessages(model as never, mixed, new Set([model.provider]), {
        providerInput: ["text", "image", "audio"],
      }),
    );
    expect(wire).not.toContain(original.toString("base64"));
    expect(wire.includes(sound.bytes.toString("base64"))).toBe(enabled);
  },
);

async function videoSoundFixture(modalities?: string[]) {
  const owner = new AbortController().signal;
  const tool = videoTool(owner);
  const source_ref = prepareVideoView(owner, true)
    .offer("movie", async () => Buffer.alloc(1))
    .text.split("source_ref=")[1]
    ?.split(".")[0];
  const { content } = await tool.execute("call_a", { source_ref, modalities });
  const messages = [
    createAssistant(
      model as never,
      [{ type: "toolCall" as const, id: "call_a", name: "video_view", arguments: {} }],
      "toolUse",
    ),
    {
      role: "toolResult" as const,
      toolCallId: "call_a",
      toolName: "video_view",
      isError: false,
      timestamp: 2,
      content,
    },
  ];
  const project = (context: unknown, videoViewOwner: AbortSignal) =>
    materializeProviderContext({
      context: context as never,
      workspaceDir: process.cwd(),
      supportsNativeAudio: true,
      readAudioOwner: videoViewOwner,
      videoViewOwner,
    });
  const convert = (context: unknown) =>
    convertProviderResponsesMessages(model as never, context as never, new Set([model.provider]), {
      providerInput: ["text", "image", "audio"],
    });
  return { owner, context: { messages, tools: [tool] }, project, convert };
}

it("does not carry sound over from an earlier projected context", async () => {
  const { owner, context, project, convert } = await videoSoundFixture();
  const wire = (input: unknown) => JSON.stringify(convert(input));
  const current = await project(context, owner);
  expect(wire(current)).toContain(sound.bytes.toString("base64"));
  const later = await project(context, new AbortController().signal);
  expect(wire(later)).not.toContain(sound.bytes.toString("base64"));
  const replay = await project(current, new AbortController().signal);
  expect(wire(replay)).not.toContain(sound.bytes.toString("base64"));
  expect(wire(await project(current, owner))).not.toContain(sound.bytes.toString("base64"));
});

it("keeps video sound outside the reused tool result projection", async () => {
  const { configureAiTransportHost, getAiTransportHost } =
    await import("../../../../packages/ai/src/host.js");
  const { freezeJsonSnapshot, isDeeplyFrozenPlainData } =
    await import("../../../shared/immutable-data.js");
  const host = getAiTransportHost();
  onTestFinished(() => configureAiTransportHost(host));
  configureAiTransportHost({ immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData } });
  // Only tool results without media blocks are eligible for projection caching.
  const { owner, context, project, convert } = await videoSoundFixture(["audio"]);
  const current = await project(context, owner);
  const frozen = current.messages.map(freezeJsonSnapshot);
  const first = convert({ ...current, messages: frozen });
  expect(JSON.stringify(first)).toContain(sound.bytes.toString("base64"));
  const replay = convert({ ...current, messages: frozen.slice(0, context.messages.length) });
  expect(first[1]).toMatchObject({ type: "function_call_output" });
  expect(replay[1]).toBe(first[1]);
  expect(JSON.stringify(replay)).not.toContain(sound.bytes.toString("base64"));
});
