import { createHash } from "node:crypto";
import type { VideoToolClip } from "@openclaw/ai/provider-types";
import { Type } from "typebox";
import type { ImageContent, TextContent } from "../../llm/types.js";
import type { AgentMessage } from "../runtime/index.js";
import type { AnyAgentTool } from "./common.js";

// Loaders run during a later tool call, after the model request that offered them has closed.
type VideoLoader = (signal: AbortSignal) => Promise<Buffer>;
// Sound belongs only to the result the tool returned: same array, same blocks, same field values.
type VideoSound = VideoToolClip & {
  seal: string;
  content: (TextContent | ImageContent)[];
  blocks: (TextContent | ImageContent)[];
};
const sealContent = (content: (TextContent | ImageContent)[]) =>
  createHash("sha256").update(JSON.stringify(content)).digest("hex");
type VideoTurn = {
  sources: Map<string, VideoLoader>;
  audio: Map<string, VideoSound>;
  acceptsAudio: boolean;
};
const turns = new WeakMap<AbortSignal, VideoTurn>();

export function prepareVideoView(owner: AbortSignal, acceptsAudio: boolean) {
  const turn = turns.get(owner) ?? {
    sources: new Map<string, VideoLoader>(),
    audio: new Map<string, VideoSound>(),
    acceptsAudio,
  };
  turn.sources.clear();
  turn.acceptsAudio = acceptsAudio;
  turns.set(owner, turn);
  return {
    audio: turn.audio,
    offer(identity: string, load: VideoLoader): TextContent {
      const ref = createHash("sha256").update(identity).digest("hex").slice(0, 24);
      turn.sources.set(ref, load);
      return {
        type: "text",
        text: `Video attachment: use video_view with source_ref=${ref}. ${acceptsAudio ? "Frames and audio available." : "Frames only; audio input unavailable."}`,
      };
    },
  };
}

/** Releases sound only for unchanged results, newest first, within the request audio budget. */
export function admitVideoSound(
  messages: readonly AgentMessage[],
  sounds: ReadonlyMap<string, VideoSound>,
  budget: { remaining: number },
) {
  const audio = new Map<string, VideoToolClip>();
  const withheld: { index: number; text: string }[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "toolResult" || message.toolName !== "video_view") {
      continue;
    }
    const sound = sounds.get(message.toolCallId);
    if (!sound) {
      continue;
    }
    const unchanged =
      !message.isError &&
      message.content === sound.content &&
      sound.content.length === sound.blocks.length &&
      sound.blocks.every((block, at) => sound.content[at] === block) &&
      sealContent(sound.content) === sound.seal;
    const bytes = Buffer.byteLength(sound.data, "base64");
    if (unchanged && bytes <= budget.remaining) {
      budget.remaining -= bytes;
      audio.set(message.toolCallId, sound);
    } else {
      const reason = unchanged
        ? "audio input limit reached. Read a shorter range"
        : "the result changed after decoding";
      withheld.unshift({
        index,
        text: `Video sound from tool result ${message.toolCallId} was not sent: ${reason}.`,
      });
    }
  }
  return { audio, withheld };
}

export function createVideoViewTool(owner: AbortSignal): AnyAgentTool {
  return {
    name: "video_view",
    catalogMode: "direct-only",
    label: "View video",
    description:
      "Inspect an attached video by source_ref. Times are seconds. Use modalities: [] for metadata. Request a time range for timestamped frames and sound when supported. Pass the returned cursor to continue.",
    parameters: Type.Object(
      {
        source_ref: Type.String(),
        start: Type.Optional(Type.Number({ minimum: 0 })),
        end: Type.Optional(Type.Number({ minimum: 0 })),
        fps: Type.Optional(Type.Number({ minimum: 0.25, maximum: 4, default: 1 })),
        modalities: Type.Optional(
          Type.Array(Type.Union([Type.Literal("frames"), Type.Literal("audio")]), { maxItems: 2 }),
        ),
        resolution: Type.Optional(Type.Integer({ minimum: 64, maximum: 720, default: 360 })),
        cursor: Type.Optional(Type.Number({ minimum: 0 })),
      },
      { additionalProperties: false },
    ),
    async execute(callId, args, signal) {
      const turn = turns.get(owner);
      const ref =
        args && typeof args === "object" && "source_ref" in args ? args.source_ref : undefined;
      const load = typeof ref === "string" && turn?.sources.get(ref);
      if (!turn || !load) {
        throw new Error(
          "Unknown video attachment. Use a source_ref offered in this turn, or ask the user to attach the video again.",
        );
      }
      const active = signal ? AbortSignal.any([owner, signal]) : owner;
      active.throwIfAborted();
      const { readVideoPage } = await import("../../media/video-view.js");
      const page = await readVideoPage(await load(active), args, turn.acceptsAudio, active);
      active.throwIfAborted();
      const content: (TextContent | ImageContent)[] = [
        { type: "text", text: JSON.stringify(page.metadata) },
      ];
      for (const frame of page.frames) {
        content.push(
          { type: "text", text: `${frame.time}s` },
          { type: "image", mimeType: "image/png", data: frame.data },
        );
      }
      if (page.audio) {
        if (turn.audio.size >= 16) {
          content.push({
            type: "text",
            text: "Audio omitted: video audio limit reached for this turn.",
          });
        } else {
          const marker: TextContent = {
            type: "text",
            text: "Sound is available in the current turn only. Read again for later audio questions; if no source_ref is offered, ask the user to attach the video again.",
          };
          content.push(marker);
          turn.audio.set(callId, {
            marker,
            text: marker.text,
            data: page.audio.toString("base64"),
            content,
            blocks: [...content],
            seal: sealContent(content),
          });
        }
      }
      return { content, details: page.metadata };
    },
  };
}
