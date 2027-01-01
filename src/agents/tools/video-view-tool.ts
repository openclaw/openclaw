import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ImageContent, TextContent } from "../../llm/types.js";
import { isReadAudioBlock, markVideoSound } from "../read-audio.js";
import type { ReadToolOptions } from "../sessions/tools/read.js";
import type { AnyAgentTool } from "./common.js";

type LoadVideo = (signal: AbortSignal) => Promise<Buffer>;
type VideoSources = Map<string, { load: LoadVideo; blockImages: boolean }>;
const turns = new WeakMap<
  AbortSignal,
  { sources: VideoSources; sound: boolean; inspected: number }
>();

export function hasInspectedVideo(owner: AbortSignal) {
  return (turns.get(owner)?.inspected ?? 0) > 0;
}
const inspections = new WeakMap<object, { owner: AbortSignal; blocks: TextContent[] }>();

export function settleVideoInspection(summary: object, retained: readonly unknown[]) {
  const inspection = inspections.get(summary);
  if (!inspection) {
    return;
  }
  inspections.delete(summary);
  const { owner, blocks } = inspection;
  const turn = turns.get(owner);
  if (
    turn &&
    !blocks.some(
      (block) =>
        retained.includes(block) && (videoFrameFor(block, owner) || isReadAudioBlock(block)),
    )
  ) {
    turn.inspected--;
  }
}
// Only the live receipt can carry its frame. Serialized history contains text alone.
const frames = new WeakMap<
  TextContent,
  { owner: AbortSignal; text: string; image: ImageContent }
>();

export function videoFrameFor(block: TextContent, owner: AbortSignal): ImageContent | undefined {
  const frame = frames.get(block);
  return frame?.owner === owner && !owner.aborted && frame.text === block.text
    ? frame.image
    : undefined;
}

/** Replaces the turn's readable videos; undefined when the turn has no video_view tool. */
export function prepareVideoView(owner: AbortSignal, blockImages = false, supportsAudio = true) {
  const turn = turns.get(owner);
  const sound = supportsAudio && turn?.sound;
  const sources = turn?.sources;
  sources?.clear();
  return (
    sources &&
    ((identity: string, load: LoadVideo): TextContent => {
      if (blockImages && !sound) {
        return { type: "text", text: "Video omitted: both frames and sound are unavailable." };
      }
      const ref = createHash("sha256").update(identity).digest("hex").slice(0, 24);
      sources.set(ref, { load, blockImages });
      if (blockImages) {
        return {
          type: "text",
          text: `Video attachment: Image reading is disabled. Use video_view for sound only. source_ref=${ref}.`,
        };
      }
      return {
        type: "text",
        text: `Video attachment: use video_view${sound ? "" : " for frames only"} with source_ref=${ref}.`,
      };
    })
  );
}

const parameters = Type.Object(
  {
    source_ref: Type.String(),
    show: Type.Union([Type.Literal("frames"), Type.Literal("sound")]),
    start: Type.Optional(Type.Number({ minimum: 0, default: 0 })),
    end: Type.Optional(Type.Number({ minimum: 0 })),
    fps: Type.Optional(Type.Number({ minimum: 0.1, maximum: 8, default: 1 })),
  },
  { additionalProperties: false },
);

export function createVideoViewTool({
  owner,
  config,
  onAudio,
}: {
  owner: AbortSignal;
  config?: OpenClawConfig;
  onAudio?: ReadToolOptions["onReadAudio"];
}): AnyAgentTool {
  const turn = { sources: new Map(), sound: Boolean(onAudio), inspected: 0 };
  turns.set(owner, turn);
  return {
    name: "video_view",
    label: "View video",
    catalogMode: "direct-only",
    description:
      "Look at or listen to part of an attached video. Times are seconds. One call returns up to 8 frames with approximate times or 30 seconds of sound, so call it twice when both matter.",
    parameters,
    async execute(_callId, args, signal) {
      const { source_ref, show, start = 0, end, fps = 1 } = args as Static<typeof parameters>;
      const source = turns.get(owner)?.sources.get(source_ref);
      if (!source) {
        throw new Error("Unknown video. Use a source_ref from this conversation.");
      }
      if (show === "frames" && source.blockImages) {
        throw new Error("Image reading is disabled.");
      }
      const { load } = source;
      if (show === "sound" && !onAudio) {
        throw new Error("Audio is disabled for this chat. Use frames.");
      }
      if (show === "sound" && onAudio?.available?.() !== true) {
        throw new Error("The current model cannot hear sound. Use frames.");
      }
      const active = signal ? AbortSignal.any([owner, signal]) : owner;
      const { readVideoPart } = await import("../../media/video-view.js");
      const part = await readVideoPart(
        await load(active),
        { show, start, end, fps },
        active,
        config,
      );
      active.throwIfAborted();
      const content: TextContent[] = [{ type: "text", text: part.summary }];
      for (const frame of part.frames) {
        const receipt: TextContent = { type: "text", text: `about ${frame.time.toFixed(1)}s` };
        frames.set(receipt, {
          owner,
          text: receipt.text,
          image: { type: "image", mimeType: "image/png", data: frame.data },
        });
        content.push(receipt);
      }
      if (part.sound && onAudio) {
        content.push(markVideoSound(onAudio({ data: part.sound, mimeType: "audio/wav" })));
      }
      const blocks = content.slice(1);
      if (blocks.some((block) => frames.has(block) || isReadAudioBlock(block))) {
        turn.inspected++;
        inspections.set(content[0]!, { owner, blocks });
      }
      return { content, details: undefined };
    },
  };
}
