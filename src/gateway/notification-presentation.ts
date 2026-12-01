// Channel-neutral chat message for one notification: a presentation that channels render
// natively, and authored fallback text with the same content for channels without it.
import type { MessagePresentation } from "../interactive/payload.js";

/** Bold title that links into the Control UI, then the body. Nothing in it acts on the claw. */
export function buildNotificationChatPayload(params: {
  copy: { title: string; body: string };
  url?: string;
}): { text: string; presentation: MessagePresentation; presentationTextMode: "fallback" } {
  const { copy, url } = params;
  return {
    text: [copy.title, copy.body, url].filter(Boolean).join("\n"),
    presentation: {
      title: copy.title,
      ...(url ? { titleUrl: url } : {}),
      blocks: [{ type: "text", text: copy.body }],
    },
    presentationTextMode: "fallback",
  };
}
