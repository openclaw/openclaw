import type { MessagePresentation } from "../interactive/payload.js";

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
