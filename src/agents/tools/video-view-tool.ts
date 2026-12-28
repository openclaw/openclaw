import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import type { ImageContent, TextContent } from "../../llm/types.js";
import type { StreamFn } from "../runtime/index.js";
import type { ReadToolOptions } from "../sessions/tools/read.js";
import type { AnyAgentTool } from "./common.js";

type LoadVideo = (signal: AbortSignal) => Promise<Buffer>;
type VideoSources = Map<string, LoadVideo>;
const turns = new WeakMap<AbortSignal, VideoSources>();

/** Replaces the turn's readable videos; undefined when the turn has no video_view tool. */
export function prepareVideoView(owner: AbortSignal) {
  const sources = turns.get(owner);
  sources?.clear();
  return (
    sources &&
    ((identity: string, load: LoadVideo): TextContent => {
      const ref = createHash("sha256").update(identity).digest("hex").slice(0, 24);
      sources.set(ref, load);
      return { type: "text", text: `Video attachment: use video_view with source_ref=${ref}.` };
    })
  );
}

/** Hides the tool on routes that cannot receive sound, where no video is offered. */
export function withoutVideoView(streamFn: StreamFn): StreamFn {
  return (model, context, options) =>
    streamFn(
      model,
      context.tools?.some((tool) => tool.name === "video_view")
        ? { ...context, tools: context.tools.filter((tool) => tool.name !== "video_view") }
        : context,
      options,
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
  onAudio,
}: {
  owner: AbortSignal;
  onAudio?: ReadToolOptions["onReadAudio"];
}): AnyAgentTool {
  turns.set(owner, new Map());
  return {
    name: "video_view",
    label: "View video",
    catalogMode: "direct-only",
    description:
      "Look at or listen to part of an attached video. Times are seconds. One call returns up to 8 frames with approximate times or 30 seconds of sound, so call it twice when both matter.",
    parameters,
    async execute(_callId, args, signal) {
      const { source_ref, show, start = 0, end, fps = 1 } = args as Static<typeof parameters>;
      const load = turns.get(owner)?.get(source_ref);
      if (!load) {
        throw new Error("Unknown video. Use a source_ref from this conversation.");
      }
      if (show === "sound" && onAudio?.available?.() !== true) {
        throw new Error("The current model cannot hear sound. Use frames.");
      }
      const active = signal ? AbortSignal.any([owner, signal]) : owner;
      const { readVideoPart } = await import("../../media/video-view.js");
      const part = await readVideoPart(await load(active), { show, start, end, fps }, active);
      active.throwIfAborted();
      const content: (TextContent | ImageContent)[] = [{ type: "text", text: part.summary }];
      for (const frame of part.frames) {
        content.push(
          { type: "text", text: `about ${frame.time.toFixed(1)}s` },
          { type: "image", mimeType: "image/png", data: frame.data },
        );
      }
      if (part.sound && onAudio) {
        content.push(onAudio({ data: part.sound, mimeType: "audio/wav" }));
      }
      return { content, details: undefined };
    },
  };
}
