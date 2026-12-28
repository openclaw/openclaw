import { createHash } from "node:crypto";
import { Type } from "typebox";
import type { ImageContent, TextContent } from "../../llm/types.js";
import { sealReadAudio } from "../read-audio.js";
import type { ReadToolOptions } from "../sessions/tools/read.js";
import type { AnyAgentTool } from "./common.js";

// Loaders run during a later tool call, after the model request that offered them has closed.
type VideoLoader = (signal: AbortSignal) => Promise<Buffer>;
type VideoTurn = { sources: Map<string, VideoLoader>; acceptsAudio: boolean };
const turns = new WeakMap<AbortSignal, VideoTurn>();
const soundNote =
  "Sound is available in the current turn only. Read again for later audio questions; if no source_ref is offered, ask the user to attach the video again.";

export function prepareVideoView(owner: AbortSignal, acceptsAudio: boolean) {
  const turn = turns.get(owner) ?? { sources: new Map<string, VideoLoader>(), acceptsAudio };
  turn.sources.clear();
  turn.acceptsAudio = acceptsAudio;
  turns.set(owner, turn);
  return {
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

export function createVideoViewTool(
  owner: AbortSignal,
  onReadAudio?: ReadToolOptions["onReadAudio"],
): AnyAgentTool {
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
    async execute(_callId, args, signal) {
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
      // The host's recording receiver, as for `read`: it exists only with Audio recordings on.
      const receive =
        turn.acceptsAudio && onReadAudio?.available?.() !== false ? onReadAudio : undefined;
      const { readVideoPage } = await import("../../media/video-view.js");
      const page = await readVideoPage(await load(active), args, Boolean(receive), active);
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
      if (page.audio && receive) {
        const marker = receive({ data: page.audio, mimeType: "audio/wav", note: soundNote });
        content.push(marker);
        sealReadAudio(marker, content, "Video sound");
      }
      return { content, details: page.metadata };
    },
  };
}
