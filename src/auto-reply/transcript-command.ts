import type { MsgContext } from "./templating.js";

const transcriptCommand = Symbol.for("openclaw.transcriptCommand");

type CommandContext = Pick<MsgContext, "commandText" | "Transcript"> & {
  [transcriptCommand]?: boolean;
};

export function markTranscriptCommand(ctx: CommandContext, fromTranscript: boolean): void {
  // A second media pass sees the rewritten command aliases, not the original caption.
  ctx[transcriptCommand] ??= fromTranscript;
}

export function isTranscriptCommand(ctx: CommandContext, commandText = ctx.commandText): boolean {
  // Only infer origin for unmarked contexts. A typed command may repeat the audio verbatim.
  return (
    ctx[transcriptCommand] ??
    (ctx.Transcript !== undefined && commandText === ctx.Transcript.replace(/\\n/g, " ").trim())
  );
}
