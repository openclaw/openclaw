import type { TemplateContext } from "../templating.js";

export function resolveSessionReplyMessageId(
  ctx: Pick<
    TemplateContext,
    "InputProvenance" | "InternalTurnSource" | "ReplyToId" | "MessageSid" | "MessageSidFull"
  >,
): string | undefined {
  if (ctx.InputProvenance?.kind === "internal_system") {
    return ctx.InputProvenance.sourceTool === "restart-sentinel" ? ctx.ReplyToId : undefined;
  }
  // System wakes retain MessageSid for settlement, not as a channel message ID.
  return ctx.InternalTurnSource === "event" ? undefined : (ctx.MessageSidFull ?? ctx.MessageSid);
}
